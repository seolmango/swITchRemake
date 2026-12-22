import {
    CanActivate,
    ExecutionContext,
    HttpException,
    HttpStatus,
    Injectable,
    ServiceUnavailableException,
} from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { RATE_LIMIT_KEY, RateLimitOptions } from './ratelimiter.decorator';
import { RedisService } from './redis/redis.service';
import { SessionSecurityService } from './session/session-security.service';
import { createHash } from 'node:crypto';

/**
 * 자동 점검용 완화 배수.
 *
 * 브라우저 자동 점검은 한 IP에서 몇십 개의 계정을 만들고 지운다. `/auth/verify`가 IP당 분당
 * 5회라 그 흐름은 원래 한도 안에서 끝날 수가 없다 — 그렇다고 한도를 유지한 채 점검을 포기하면,
 * 정작 사용자가 지나는 길을 아무도 안 밟아 보게 된다.
 *
 * **끄는 것이 아니라 넓히는 것**이다. 가드는 그대로 돌고 한도만 커진다. 그리고 `APP_ENV=prod`
 * 에서는 부팅이 거부된다(`assertRateLimitPolicy`). `EMAIL_TRANSPORT=sink`와 같은 취급이다.
 */
export const RATE_LIMIT_RELAXED_FACTOR = 50;
const NAT_IP_FACTOR = 4;
// A fixed aggregate protects JWT/DB work when callers spread requests across routes.
// Route limits below remain strict; ten players sharing one NAT can poll and refresh independently.
export const AGGREGATE_IP_LIMIT = 1_200;
export const AGGREGATE_ACTOR_LIMIT = 300;
const AGGREGATE_WINDOW_MS = 60_000;
const AUTH_TARGET_LIMIT = 5;
// (이메일, IP)보다 넉넉한 이메일 전체 상한. 한 IP는 위의 좁은 한도만큼만 여기에 보탤 수 있다.
export const AUTH_EMAIL_CEILING = 30;

export function rateLimitRelaxed(): boolean {
    return process.env.RATE_LIMIT_RELAXED === 'true';
}

/** 완화 플래그가 운영에 딸려 들어가는 것을 부팅에서 막는다. */
export function assertRateLimitPolicy(appEnv: string | undefined): void {
    if (rateLimitRelaxed() && appEnv === 'prod') {
        throw new Error('RATE_LIMIT_RELAXED=true is not allowed when APP_ENV=prod. Unset it.');
    }
}

const DEFAULT_OPTIONS: RateLimitOptions = { limit: 60, ttl: 60_000 };

abstract class RedisRateGuard {
    constructor(
        protected readonly reflector: Reflector,
        protected readonly redis: RedisService,
    ) {}

    protected options(context: ExecutionContext): RateLimitOptions {
        return this.reflector.get<RateLimitOptions>(RATE_LIMIT_KEY, context.getHandler())
            ?? this.reflector.get<RateLimitOptions>(RATE_LIMIT_KEY, context.getClass())
            ?? DEFAULT_OPTIONS;
    }

    protected scaled(limit: number): number {
        return limit > 0 && rateLimitRelaxed() ? limit * RATE_LIMIT_RELAXED_FACTOR : limit;
    }

    protected routeScope(context: ExecutionContext): string {
        // Controller/handler identity is stable for /matches/:id and other parameterized routes.
        // Never include req.url or concrete path IDs: changing an ID must not reset a bucket.
        return `${context.getClass()?.name ?? 'unknown'}.${context.getHandler()?.name ?? 'unknown'}`;
    }

    protected async consume(key: string, limit: number, ttlMs: number): Promise<void> {
        if (limit <= 0) {
            throw new HttpException('Too many requests', HttpStatus.TOO_MANY_REQUESTS);
        }
        const count = await this.dependency(() => this.redis.incrementWithTtl(key, Math.max(1, Math.ceil(ttlMs / 1000))));
        if (count > this.scaled(limit)) {
            throw new HttpException({
                statusCode: HttpStatus.TOO_MANY_REQUESTS,
                message: 'Too many requests',
                retryAfterMs: Math.max(0, await this.dependency(() => this.redis.ttlMilliseconds(key))),
            }, HttpStatus.TOO_MANY_REQUESTS);
        }
    }

    private async dependency<T>(operation: () => Promise<T>): Promise<T> {
        // Guards run before readiness and authentication. A disconnected Redis
        // must reject promptly, never admit an unmetered request or hang probes.
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            return await Promise.race([
                operation(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Rate store unavailable')), 2_000);
                }),
            ]);
        } catch {
            throw new ServiceUnavailableException('Rate limit store unavailable');
        } finally { if (timer) clearTimeout(timer); }
    }
}

/**
 * JWT 검증보다 먼저 IP 비용을 센다. 잘못된 서명도 이 버킷을 지나므로 검증 CPU를 공짜로 쓸 수 없다.
 * NAT 사용자를 위해 actor 한도보다 넓게 잡지만, actor가 생겨도 이 버킷을 없애지는 않는다.
 */
@Injectable()
export class PreAuthIpRateLimiterGuard extends RedisRateGuard {
    constructor(
        reflector: Reflector,
        redis: RedisService,
        private readonly security: SessionSecurityService,
    ) {
        super(reflector, redis);
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const req = context.switchToHttp().getRequest<Record<string, any>>();
        const options = this.options(context);
        const ip = this.security.hmacIp(String(req.ip));
        await this.consume(
            `auth-rate:ip:${ip}`,
            AGGREGATE_IP_LIMIT,
            AGGREGATE_WINDOW_MS,
        );
        await this.consume(
            `auth-rate:route:${this.routeScope(context)}:ip:${ip}`,
            options.limit * NAT_IP_FACTOR,
            options.ttl,
        );
        return true;
    }
}

/** JWT 뒤에서 actor와 공격 대상 계정을 각각 센다. 카운터는 모든 인스턴스가 같은 Redis를 쓴다. */
@Injectable()
export class RateLimiterGuard extends RedisRateGuard {
    /*
     * 생성자를 물려받지 않고 다시 적는다. TypeScript는 **자기 생성자가 있는 클래스에만**
     * `design:paramtypes`를 내보내므로, 생성자를 생략하면 Nest가 주입할 것이 없다고 보고
     * 인자 없이 만든다. 그러면 `this.reflector`가 undefined인 채로 요청을 맞아 레이트리밋이
     * 걸린 모든 경로가 500을 낸다 — 이 서버에서는 사실상 API 전체다.
     */
    constructor(
        reflector: Reflector,
        redis: RedisService,
        private readonly security: SessionSecurityService,
    ) {
        super(reflector, redis);
    }

    async canActivate(context: ExecutionContext): Promise<boolean> {
        const req = context.switchToHttp().getRequest<Record<string, any>>();
        const options = this.options(context);
        if (req.user) {
            const kind = req.user.guest ? 'guest' : 'account';
            const actor = `${kind}:${req.user.id}`;
            await this.consume(`auth-rate:actor:${actor}`, AGGREGATE_ACTOR_LIMIT, AGGREGATE_WINDOW_MS);
            await this.consume(`auth-rate:route:${this.routeScope(context)}:actor:${actor}`, options.limit, options.ttl);
        }

        /*
         * 이메일만 알면 되는 요청이라, 이메일만으로 좁게 세면 남이 몇 번 두드려 주인을 잠근다.
         * 좁은 한도는 (이메일, IP)에 걸고, 로그인은 메일 요청(인증·재설정·가입)과 따로 센다.
         * 로그인의 이메일 전체 상한은 여기 두지 않는다 — 가드는 사람 확인 증명을 보기 전에 돈다.
         * HumanChallengeService.assertLoginAllowed가 증명을 받은 뒤에 센다.
         */
        const target = typeof req.body?.email === 'string' ? req.body.email.trim().toLowerCase() : '';
        if (target) {
            const login = req.routeOptions?.url === '/auth/login';
            const bucket = `auth-rate:target:${login ? 'login' : 'mail'}:${target}`;
            await this.consume(`${bucket}:ip:${this.security.hmacIp(String(req.ip))}`, AUTH_TARGET_LIMIT, AGGREGATE_WINDOW_MS);
            if (!login) await this.consume(bucket, AUTH_EMAIL_CEILING, AGGREGATE_WINDOW_MS);
        }

        /*
         * 로그인 2차 도전값의 첫 조각은 서버가 계정별 HMAC으로 발급한 불투명 대상 표지다.
         * 새 도전값을 받아도 이 조각은 같으므로 도전값을 갈아치워 대상 버킷을 초기화할 수 없다.
         * 변조한 표지는 서비스의 Redis 키와 일치하지 않아 검증까지 가지 못하고 IP 비용만 낸다.
         */
        const challenge = typeof req.body?.challengeToken === 'string' ? req.body.challengeToken : '';
        const challengeTarget = /^([0-9a-f]{64})\.[A-Za-z0-9_-]{32,}$/.exec(challenge)?.[1];
        if (challengeTarget) {
            await this.consume(
                `auth-rate:actor:mfa-challenge:${createHash('sha256').update(challenge, 'utf8').digest('hex')}`,
                options.limit,
                options.ttl,
            );
            await this.consume(`auth-rate:target:mfa:${challengeTarget}`, AUTH_TARGET_LIMIT, AGGREGATE_WINDOW_MS);
        }

        // 로그인 뒤의 2차 코드 시도도 actor 버킷과 별개의 대상 계정 버킷을 함께 센다.
        const route = String(req.routeOptions?.url ?? req.routerPath ?? req.url ?? '');
        const accountMfaTarget = req.user && !req.user.guest && (
            (req.method !== 'GET' && req.method !== 'HEAD' && route.startsWith('/users/me/mfa'))
            || typeof req.body?.secondFactorCode === 'string'
            || (req.method === 'DELETE' && route === '/users/me')
        );
        if (accountMfaTarget) {
            await this.consume(`auth-rate:target:account:${req.user.id}`, AUTH_TARGET_LIMIT, AGGREGATE_WINDOW_MS);
        }
        return true;
    }
}
