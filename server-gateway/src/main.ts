/**
 * swITch 게이트웨이.
 *
 * 사용자가 아는 주소는 여기 하나뿐이다. 자기가 몇 번 인게임 서버에 붙어 있는지, 서버가 몇 대인지,
 * 방금 늘었는지 줄었는지 알 필요가 없다 — 그걸 몰라도 되게 만드는 것이 이 프로세스의 존재 이유다.
 *
 * 하는 일은 두 가지뿐이다.
 *
 *   /game-ws/{serverId}  → 그 서버로 WebSocket 업그레이드를 넘긴다 (정확히 그 한 대)
 *   /map-bundles/*       → 한가한 서버 아무 곳으로 넘긴다 (해시로 주소가 정해지는 불변 데이터)
 *
 * 어디로 넘길지는 Redis의 heartbeat가 알려 준다. 정적 설정이 없으므로 감독자가 프로세스를
 * 늘리거나 줄여도 여기를 고칠 일이 없다.
 */

import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from 'node:http';
import { connect, isIP, type Socket } from 'node:net';
import Redis from 'ioredis';
import { makeKeys, resolveForwardedClientIp } from 'shared';
import { IpRateLimiter } from './ip-rate-limit';
import { RegistryView } from './registry-view';
import {
    filterHttpRequestHeaders,
    filterHttpResponseHeaders,
    filterWebSocketRequestHeaders,
    isPublicDownloadMethod,
    parseBackendAddress,
    requestHasBody,
    resolveBundleRoute,
    resolveWebSocketRoute,
    type Backend,
} from './routing';

const log = (message: string): void => { console.log(`[gateway] ${message}`); };

const env = (name: string, fallback: string): string => process.env[name]?.trim() || fallback;
const PORT = Number(env('GATEWAY_PORT', '4100'));
const HOST = env('GATEWAY_HOST', '0.0.0.0');
const APP_ENV = env('APP_ENV', 'dev');
const UPSTREAM_CONNECT_TIMEOUT_MS = Number(env('GATEWAY_UPSTREAM_CONNECT_TIMEOUT_MS', '3000'));
const UPSTREAM_RESPONSE_TIMEOUT_MS = Number(env('GATEWAY_UPSTREAM_RESPONSE_TIMEOUT_MS', '10000'));
const REPLAY_REQUESTS_PER_MINUTE = Number(env('GATEWAY_REPLAY_REQUESTS_PER_MINUTE', '30'));

export interface GatewayProxyLimits {
    readonly connectTimeoutMs: number;
    readonly responseTimeoutMs: number;
    readonly replayRequestsPerMinute: number;
    /** `X-Forwarded-For`를 믿을 앞단 프록시. 비어 있으면 직접 본 홉을 센다. */
    readonly trustedProxies?: readonly string[];
}

const DEFAULT_PROXY_LIMITS: GatewayProxyLimits = {
    connectTimeoutMs: UPSTREAM_CONNECT_TIMEOUT_MS,
    responseTimeoutMs: UPSTREAM_RESPONSE_TIMEOUT_MS,
    replayRequestsPerMinute: REPLAY_REQUESTS_PER_MINUTE,
    trustedProxies: env('GATEWAY_TRUSTED_PROXIES', '').split(',').map((rule) => rule.trim()).filter(Boolean),
};

type RegistrySource = Pick<RegistryView, 'servers'> & Partial<Pick<RegistryView, 'ensureServer'>>;

function portRanges(value: string): Array<{ min: number; max: number }> {
    return value.split(',').map((part) => {
        const [first, second] = part.trim().split('-', 2);
        const min = Number(first);
        const max = Number(second ?? first);
        if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max > 65_535 || min > max) {
            throw new Error(`올바르지 않은 backend port allowlist: ${part}`);
        }
        return { min, max };
    });
}

async function main(): Promise<void> {
    const redis = new Redis({
        host: env('REDIS_HOST', 'localhost'),
        port: Number(env('REDIS_PORT', '6379')),
        ...(process.env.REDIS_PASSWORD ? { password: process.env.REDIS_PASSWORD } : {}),
        lazyConnect: true,
        maxRetriesPerRequest: 2,
    });
    await redis.connect();

    const view = new RegistryView({
        redis,
        keys: makeKeys(APP_ENV),
        logger: (message, error) => { console.error(`[gateway] ${message}`, error); },
        addressPolicy: {
            // 목적지는 heartbeat가 고르지만 갈 수 있는 네트워크 범위는 운영자가 고정한다.
            // 기본값은 한 호스트 배포이고, 컨테이너/DNS 배포는 명시적으로 이름을 더한다.
            allowedHosts: env('GATEWAY_ALLOWED_GAME_HOSTS', '127.0.0.1,localhost,::1').split(',').map((host) => host.trim()).filter(Boolean),
            // GAME_PORT=0 배포는 OS의 ephemeral port를 쓰므로 기본 범위는 비특권 포트 전체다.
            // 더 좁힐 수 있는 배포에서는 환경값으로 실제 서비스 범위만 남긴다.
            allowedPortRanges: portRanges(env('GATEWAY_ALLOWED_GAME_PORTS', '1024-65535')),
        },
    });
    await view.start();

    const replayLimiter = new IpRateLimiter();
    const server = createServer((req, res) => {
        try {
            handleRequest(view, replayLimiter, req, res);
        } catch (error: unknown) {
            log(`HTTP 요청 경계에서 오류를 막았습니다: ${String(error)}`);
            if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('bad gateway');
        }
    });
    server.on('upgrade', (req, socket, head) => {
        void handleUpgrade(view, req, socket as Socket, head).catch((error: unknown) => {
            log(`WebSocket upgrade 경계에서 오류를 막았습니다: ${String(error)}`);
            socket.destroy();
        });
    });

    // 프록시가 먼저 끊으면 백엔드는 멀쩡한데 사용자만 튕긴다. 인게임 서버 쪽 타임아웃보다 길게 둔다.
    server.keepAliveTimeout = 65_000;
    server.headersTimeout = 70_000;
    // 공개 프록시에서는 끝나지 않는 요청 본문이 연결을 무기한 차지하지 못하게 상한이 필요하다.
    server.requestTimeout = 30_000;

    await new Promise<void>((resolve) => { server.listen(PORT, HOST, resolve); });
    log(`시작. ${HOST}:${PORT} — 인게임 서버 ${view.servers.size}대 확인`);

    const shutdown = (signal: string): void => {
        log(`${signal} 수신. 종료합니다.`);
        view.stop();
        server.close();
        void redis.quit().catch(() => undefined);
        process.exit(0);
    };
    process.on('SIGINT', () => shutdown('SIGINT'));
    process.on('SIGTERM', () => shutdown('SIGTERM'));
}

/** 맵 번들 등 평범한 HTTP 요청. */
export function handleRequest(
    view: RegistrySource,
    replayLimiter: IpRateLimiter,
    req: IncomingMessage,
    res: ServerResponse,
    limits: GatewayProxyLimits = DEFAULT_PROXY_LIMITS,
): void {
    const path = req.url ?? '/';
    if (path === '/healthz') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ ok: true, servers: view.servers.size }));
        return;
    }

    const resolution = resolveBundleRoute(path, view.servers);
    if (resolution.kind === 'not-found') {
        res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('not found');
        return;
    }
    if (resolution.kind === 'unavailable') {
        res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('no game server available');
        return;
    }

    const { backend, path: targetPath } = resolution.route;
    if (!isPublicDownloadMethod(req.method)) {
        res.writeHead(405, { Allow: 'GET, HEAD', 'content-type': 'text/plain; charset=utf-8' });
        res.end('method not allowed');
        return;
    }
    if (requestHasBody(req.headers)) {
        res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
        res.end('request body not allowed');
        return;
    }
    if (targetPath.startsWith('/replays/')) {
        // 신뢰 목록에 있는 홉이 붙었을 때만 forwarded 헤더를 읽는다. 아무 헤더나 믿으면 공격자가 매 요청마다
        // IP를 바꿔 limiter를 피하고, 아예 안 읽으면 리버스 프록시 뒤에서 한도 하나를 모두가 나눠 쓴다.
        const ip = resolveForwardedClientIp(
            req.socket.remoteAddress, req.headers['x-forwarded-for'], limits.trustedProxies ?? [], isIP,
        );
        if (!replayLimiter.allow(ip, limits.replayRequestsPerMinute, 60_000)) {
            res.writeHead(429, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('too many requests');
            return;
        }
    }
    /*
     * 게이트웨이가 아는 서버 목록은 heartbeat만큼 늦다. 감독자가 방금 재운 서버가 아직 "한가한 서버"로
     * 보여 그리로 보내면 연결이 거절된다(검증 스택에서 실제로 재현했다). 응답을 받기 전에 연결 자체가
     * 실패했을 때만 다음 서버로 한 번 더 보낸다. 본문 없는 GET/HEAD이고 어느 서버가 줘도 같은 파일이라
     * 다시 보내도 안전하다. 느린 응답은 다시 보내지 않는다 — 살아 있는 서버에 같은 부하를 두 번 얹게 된다.
     */
    const backends = [backend, ...(resolution.route.fallbacks ?? [])].slice(0, 2);
    let proxied: ReturnType<typeof httpRequest> | null = null;
    let responseTimer: NodeJS.Timeout | null = null;
    const badGateway = () => {
        if (res.headersSent) res.destroy();
        else {
            res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('bad gateway');
        }
    };
    const forward = (attempt: number): void => {
        const current = backends[attempt]!;
        const target = parseBackendAddress(current.address);
        if (target === null) {
            log(`올바르지 않은 backend 주소를 제외했습니다: serverId=${current.serverId}`);
            if (attempt + 1 < backends.length) forward(attempt + 1);
            else badGateway();
            return;
        }
        const request = httpRequest(
            {
                hostname: target.hostname,
                port: target.port,
                path: targetPath,
                method: req.method ?? 'GET',
                headers: filterHttpRequestHeaders(req.headers, req.socket.remoteAddress),
            },
            (upstream) => {
                if (responseTimer) clearTimeout(responseTimer);
                // The response stream has its own error boundary after headers. A short
                // body must close the client socket: ending it would claim success with
                // a mismatched Content-Length and leave the download waiting forever.
                upstream.on('error', () => res.destroy());
                upstream.on('aborted', () => res.destroy());
                // 헤더 뒤에 본문이 멎는 경우도 소켓을 영원히 점유하지 못하게 한다.
                upstream.setTimeout(limits.responseTimeoutMs, () => upstream.destroy(new Error('upstream response timeout')));
                res.writeHead(upstream.statusCode ?? 502, filterHttpResponseHeaders(upstream.headers));
                upstream.pipe(res);
            },
        );
        proxied = request;
        if (responseTimer) clearTimeout(responseTimer);
        responseTimer = setTimeout(() => request.destroy(new Error('upstream response timeout')), limits.responseTimeoutMs);
        responseTimer.unref();
        request.on('socket', (upstreamSocket) => {
            if (!upstreamSocket.connecting) return;
            const connectTimer = setTimeout(() => request.destroy(new Error('upstream connect timeout')), limits.connectTimeoutMs);
            connectTimer.unref();
            upstreamSocket.once('connect', () => clearTimeout(connectTimer));
            upstreamSocket.once('error', () => clearTimeout(connectTimer));
        });
        request.on('error', (error: unknown) => {
            if (responseTimer) clearTimeout(responseTimer);
            log(`${current.serverId}로 넘기지 못했습니다: ${String(error)}`);
            if (!res.headersSent && !res.destroyed && isConnectFailure(error) && attempt + 1 < backends.length) {
                log(`${backends[attempt + 1]!.serverId}로 다시 보냅니다`);
                forward(attempt + 1);
                return;
            }
            badGateway();
        });
        // 본문이 있는 요청은 위에서 거절했다. 그래서 다시 보낼 때도 같은 빈 요청을 보낸다.
        request.end();
    };
    req.on('aborted', () => proxied?.destroy());
    res.on('close', () => {
        if (responseTimer) clearTimeout(responseTimer);
        if (!res.writableFinished) proxied?.destroy();
    });
    forward(0);
}

/** 응답을 받기 전, 연결 자체가 이뤄지지 않은 실패. 다른 서버로 다시 보내도 같은 요청이 두 번 처리되지 않는다. */
function isConnectFailure(error: unknown): boolean {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    return ['ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND'].includes(code ?? '')
        || (error instanceof Error && error.message === 'upstream connect timeout');
}

/**
 * WebSocket 업그레이드.
 *
 * 라이브러리로 감싸지 않고 TCP를 그대로 잇는다. 업그레이드가 끝난 뒤의 WebSocket은 프레임을
 * 해석할 이유가 없는 바이트 흐름이고, 게이트웨이가 프레임을 뜯어보기 시작하면 프로토콜 버전이
 * 하나 더 생긴다 — 인게임 서버와 클라이언트 사이의 계약에 제3자가 끼는 셈이다.
 */
export async function handleUpgrade(view: RegistrySource, req: IncomingMessage, socket: Socket, head: Buffer): Promise<void> {
    // The client can reset while an asynchronous registry lookup is pending,
    // before the upstream and its error/close handlers exist.
    socket.once('error', () => socket.destroy());
    const path = req.url ?? '/';
    let resolution = resolveWebSocketRoute(path, view.servers);
    if (resolution.kind === 'not-found') {
        socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        return;
    }
    if (resolution.kind === 'unavailable' && view.ensureServer) {
        socket.pause();
        const serverId = new URL(path, 'http://gateway.invalid').pathname.split('/')[2]!;
        const server = await view.ensureServer(serverId);
        if (socket.destroyed) return;
        // Keep this request's validated lookup even if a periodic refresh
        // concurrently replaces the cached map with an earlier snapshot.
        if (server) resolution = resolveWebSocketRoute(path, new Map([[serverId, server]]));
    }
    if (resolution.kind !== 'route') {
        // 지금은 없는 서버다. 방이 옮겨 갔거나 막 사라진 것이므로 클라이언트가 매칭 서버에
        // 다시 물어보게 한다 — 그 경로가 새 주소를 알려 준다.
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        return;
    }

    const { backend, path: targetPath } = resolution.route;
    const target = parseBackendAddress(backend.address);
    if (target === null) {
        log(`올바르지 않은 WebSocket backend 주소를 제외했습니다: serverId=${backend.serverId}`);
        socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n');
        return;
    }
    const upstream = connect(target.port, target.hostname, () => {
        upstream.setTimeout(0);
        const headers = [`GET ${targetPath} HTTP/1.1`];
        for (const [name, value] of Object.entries(
            filterWebSocketRequestHeaders(req.headers, req.socket.remoteAddress),
        )) {
            for (const single of Array.isArray(value) ? value : [value]) headers.push(`${name}: ${single}`);
        }
        upstream.write(`${headers.join('\r\n')}\r\n\r\n`);
        if (head.length > 0) upstream.write(head);
        upstream.pipe(socket);
        socket.pipe(upstream);
    });
    upstream.setTimeout(UPSTREAM_CONNECT_TIMEOUT_MS, () => upstream.destroy(new Error('upstream connect timeout')));

    const drop = (error: unknown): void => {
        if (error !== undefined) log(`${backend.serverId} WebSocket 중계 실패: ${String(error)}`);
        socket.destroy();
        upstream.destroy();
    };
    upstream.on('error', drop);
    socket.on('error', drop);
    // 한쪽이 닫히면 반대쪽도 닫는다. 안 그러면 소켓이 반쯤 열린 채 쌓인다.
    upstream.on('close', () => socket.destroy());
    socket.on('close', () => upstream.destroy());
}

export type { Backend };

if (require.main === module) {
    main().catch((error: unknown) => {
        console.error('[gateway] 기동 실패', error);
        process.exit(1);
    });
}
