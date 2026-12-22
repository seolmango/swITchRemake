import assert from 'node:assert/strict';
import test from 'node:test';
import { NotFoundException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import * as schema from '../database/schema';
import { SessionService } from './session.service';

function harness(found = true) {
    const events: string[] = [];
    let revokeCondition: SQL | undefined;
    const tx = {
        select: () => ({ from: (table: unknown) => ({ where: () => Object.assign(
            Promise.resolve(found ? [{ familyId: 'family-1' }] : []),
            { for: async (mode: string) => { events.push(`lock-${table === schema.users ? 'user' : 'other'}-${mode}`); return []; } },
        ) }) }),
        update: () => ({ set: () => ({ where: (condition: SQL) => ({ returning: async () => {
            events.push('revoke');
            revokeCondition = condition;
            return [{ id: 'successor' }];
        } }) }) }),
    };
    const db = { transaction: async (run: (value: typeof tx) => unknown) => run(tx) };
    const service = new SessionService(db as never, new ConfigService({}));
    return { service, events, query: () => new PgDialect().sqlToQuery(revokeCondition!) };
}

test('세션 하나를 끊을 때 사용자 행을 먼저 잠그고 회전 후계까지 같은 계보를 끊는다', async () => {
    for (const method of ['revoke', 'revokeCurrent'] as const) {
        const { service, events, query } = harness();
        await service[method](7, 'session-1');
        assert.deepEqual(events, ['lock-user-update', 'revoke']);
        assert.ok(query().params.includes('family-1'));
        assert.equal(query().params.includes('session-1'), false);
    }
    await assert.rejects(harness(false).service.revoke(7, 'someone-else'), NotFoundException);
});

test('다른 세션 전부 끊기도 사용자 행을 먼저 잠근다', async () => {
    const { service, events } = harness();
    await service.revokeOthers(7, 'current');
    assert.deepEqual(events, ['lock-user-update', 'revoke']);
});
