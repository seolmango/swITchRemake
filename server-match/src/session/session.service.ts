import {
    ForbiddenException,
    Inject,
    Injectable,
    Logger,
    NotFoundException,
    OnModuleDestroy,
    OnModuleInit,
} from '@nestjs/common';
import { and, desc, eq, gt, isNotNull, isNull, lt, ne } from 'drizzle-orm';
import { PostgresJsDatabase } from 'drizzle-orm/postgres-js';
import { ConfigService } from '@nestjs/config';
import { DRIZZLE } from '../database/database.module';
import * as schema from '../database/schema';

/** 비밀번호 변경처럼 세션 쓰기를 다른 변경과 원자적으로 묶을 때 공유하는 트랜잭션 핸들. */
export type SessionTransaction = Parameters<Parameters<PostgresJsDatabase<typeof schema>['transaction']>[0]>[0];

/** 회전·제재와 같은 순서(사용자 행 다음 세션 행)로 잠근다. */
async function lockUser(database: SessionTransaction, userId: number): Promise<void> {
    await database.select({ id: schema.users.id }).from(schema.users)
        .where(eq(schema.users.id, userId)).for('update');
}

@Injectable()
export class SessionService implements OnModuleInit, OnModuleDestroy {
    private readonly ipRetentionDays: number;
    private readonly logger = new Logger(SessionService.name);
    private cleanupTimer?: NodeJS.Timeout;

    constructor(
        @Inject(DRIZZLE) private readonly db: PostgresJsDatabase<typeof schema>,
        configService: ConfigService,
    ) {
        this.ipRetentionDays = Number(configService.get<string>('SESSION_IP_RETENTION_DAYS', '7'));
        if (!Number.isInteger(this.ipRetentionDays) || this.ipRetentionDays < 1) {
            throw new Error('SESSION_IP_RETENTION_DAYS must be a positive integer');
        }
    }

    onModuleInit(): void {
        void this.runIpCleanup();
        this.cleanupTimer = setInterval(() => void this.runIpCleanup(), 60 * 60 * 1000);
        this.cleanupTimer.unref();
    }

    onModuleDestroy(): void {
        if (this.cleanupTimer) {
            clearInterval(this.cleanupTimer);
        }
    }

    async list(userId: number, currentSessionId: string) {
        const now = new Date();
        const rows = await this.db.select({
            id: schema.sessions.id,
            deviceLabel: schema.sessions.deviceLabel,
            createdAt: schema.sessions.createdAt,
            lastUsedAt: schema.sessions.lastUsedAt,
            expiresAt: schema.sessions.expiresAt,
        }).from(schema.sessions).where(and(
            eq(schema.sessions.userId, userId),
            isNull(schema.sessions.revokedAt),
            gt(schema.sessions.expiresAt, now),
        )).orderBy(desc(schema.sessions.lastUsedAt));

        return rows.map((row) => ({
            ...row,
            current: row.id === currentSessionId,
        }));
    }

    async revoke(userId: number, sessionId: string): Promise<void> {
        if (!await this.revokeFamily(userId, sessionId)) throw new NotFoundException('Session not found');
    }

    async revokeCurrent(userId: number, sessionId: string): Promise<void> {
        await this.revokeFamily(userId, sessionId);
    }

    /**
     * 그 세션의 로그인 계보 전체를 끊는다. 회전은 같은 계보에 새 행을 넣으므로, 행 하나만
     * 끊으면 방금 회전한 후계가 살아남는다.
     */
    private async revokeFamily(userId: number, sessionId: string): Promise<boolean> {
        return this.db.transaction(async (tx) => {
            await lockUser(tx, userId);
            const [session] = await tx.select({ familyId: schema.sessions.familyId })
                .from(schema.sessions)
                .where(and(eq(schema.sessions.id, sessionId), eq(schema.sessions.userId, userId)));
            if (!session) return false;
            const now = new Date();
            const revoked = await tx.update(schema.sessions).set({ revokedAt: now }).where(and(
                eq(schema.sessions.userId, userId),
                eq(schema.sessions.familyId, session.familyId),
                isNull(schema.sessions.revokedAt),
                gt(schema.sessions.expiresAt, now),
            )).returning({ id: schema.sessions.id });
            return revoked.length > 0;
        });
    }

    async revokeOthers(
        userId: number,
        currentSessionId: string,
        tx?: SessionTransaction,
    ): Promise<number> {
        const run = async (database: SessionTransaction): Promise<number> => {
            // 진행 중인 회전이 끝난 뒤에 UPDATE를 시작해야 후계 세션이 보인다.
            await lockUser(database, userId);
            const revoked = await database.update(schema.sessions).set({
                revokedAt: new Date(),
            }).where(and(
                eq(schema.sessions.userId, userId),
                ne(schema.sessions.id, currentSessionId),
                isNull(schema.sessions.revokedAt),
            )).returning({ id: schema.sessions.id });

            return revoked.length;
        };
        return tx ? run(tx) : this.db.transaction(run);
    }

    /**
     * 이 계정의 살아 있는 세션을 전부 끊는다.
     *
     * 비밀번호 재설정이 쓴다. 되찾는 상황은 대개 남이 들어와 있을지도 모르는 상황이라,
     * 남의 세션을 살려 두면 비밀번호만 바뀌고 접근은 그대로 남는다.
     */
    async revokeAll(userId: number, tx?: SessionTransaction): Promise<number> {
        const run = async (database: SessionTransaction): Promise<number> => {
            const revoked = await database.update(schema.sessions).set({
                revokedAt: new Date(),
            }).where(and(
                eq(schema.sessions.userId, userId),
                isNull(schema.sessions.revokedAt),
            )).returning({ id: schema.sessions.id });
            return revoked.length;
        };
        return tx ? run(tx) : this.db.transaction(run);
    }

    async assertOwnedActiveSession(
        userId: number,
        sessionId: string,
        tx?: SessionTransaction,
    ): Promise<void> {
        const run = async (database: SessionTransaction): Promise<void> => {
            const [session] = await database.select({ id: schema.sessions.id })
                .from(schema.sessions)
                .where(and(
                    eq(schema.sessions.id, sessionId),
                    eq(schema.sessions.userId, userId),
                    isNull(schema.sessions.revokedAt),
                    gt(schema.sessions.expiresAt, new Date()),
                ));
            if (!session) {
                throw new ForbiddenException('Current session is no longer active');
            }
        };
        return tx ? run(tx) : this.db.transaction(run);
    }

    /**
     * 보관 기간이 지난 원본 IP를 지운다. **주기 작업에서만 부른다.**
     *
     * 조건에 사용자 구분이 없어서 세션 테이블 전체를 훑는다. 예전에는 로그인·토큰 회전·세션
     * 목록 조회가 매번 이걸 불렀는데, 그 테이블은 로그인마다 커지는 테이블이라 인증 경로가
     * 시간에 비례해 느려지는 모양이었다. 정리는 이미 도는 타이머가 한다.
     */
    async purgeExpiredEncryptedIps(now = new Date()): Promise<void> {
        const cutoff = new Date(now.getTime() - this.ipRetentionDays * 24 * 60 * 60 * 1000);
        await this.db.update(schema.sessions).set({ ipEncrypted: null }).where(and(
            isNotNull(schema.sessions.ipEncrypted),
            lt(schema.sessions.createdAt, cutoff),
        ));
    }

    private async runIpCleanup(): Promise<void> {
        try {
            await this.purgeExpiredEncryptedIps();
        } catch (error) {
            this.logger.error('Failed to purge expired encrypted session IPs', error);
        }
    }
}
