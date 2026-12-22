/**
 * 실제 충돌 결과 위에서 은신 판정을 확인한다. 벽에 붙는 위치는 손으로 고른 좌표가 아니라
 * 시뮬레이션이 만드는 부동소수점 좌표여야 버그가 재현된다.
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { isConcealed } from 'shared';
import { GAMEPLAY } from '../config/gameplay';
import { resolvePlayerCollisions } from '../simulation/player-collision';
import { resolveStatic } from '../simulation/static-collision';
import { stormRect } from '../simulation/storm';
import { makePlayer, makeWorld, mapFromRows, TEST_TILE_SIZE } from '../simulation/testing';
import { toVisibilityWorld, type World } from '../simulation/world';

const RADIUS = GAMEPLAY.PLAYER_RADIUS_PX;
/** 한 tick의 이동 거리보다 조금 큰 값까지 섞는다. */
const STEPS = [3.7, 8.96, 17.3, 48];

function concealedAll(world: World): boolean {
    const view = toVisibilityWorld(world);
    return view.players.every((player) => isConcealed(view, player));
}

/** 사방이 벽인 3x3 수풀과, 그 안 가운데의 벽 기둥. */
const ROOM = ['#######', '#bbbbb#', '#bbbbb#', '#bb#bb#', '#bbbbb#', '#bbbbb#', '#######'];
const CENTERS = [1.5, 2.5, 3.5, 4.5, 5.5];

test('수풀 안에서 어느 각도로 벽을 밀어도 은신이 풀리지 않는다', () => {
    const player = makePlayer(1, 1, 1);
    const world = makeWorld(mapFromRows(ROOM), [player]);
    const storm = stormRect(world);

    for (const cx of CENTERS) {
        for (const cy of CENTERS) {
            if (cx === 3.5 && cy === 3.5) continue;
            for (let angle = 0; angle < 360; angle += 7) {
                for (const step of STEPS) {
                    player.x = cx * TEST_TILE_SIZE + 0.123;
                    player.y = cy * TEST_TILE_SIZE - 0.377;
                    const dx = Math.cos((angle * Math.PI) / 180) * step;
                    const dy = Math.sin((angle * Math.PI) / 180) * step;
                    for (let tick = 0; tick < 80; tick++) {
                        const next = resolveStatic(world.map, player.x + dx, player.y + dy, RADIUS, storm);
                        player.x = next.x;
                        player.y = next.y;
                        assert.ok(concealedAll(world), `angle=${angle} step=${step} at (${player.x}, ${player.y})`);
                    }
                }
            }
        }
    }
});

test('벽 앞에서 두 사람이 겹쳐 밀어도 둘 다 은신이다', () => {
    const a = makePlayer(1, 1, 1);
    const b = makePlayer(2, 2, 1);
    const world = makeWorld(mapFromRows(['#####', '#bbb#', '#####']), [a, b]);
    const storm = stormRect(world);

    for (const speed of [0, 538, 1600]) {
        a.x = 1.5 * TEST_TILE_SIZE;
        a.y = b.y = 1.5 * TEST_TILE_SIZE + 0.21;
        b.x = 2.4 * TEST_TILE_SIZE;
        a.vx = speed;
        b.vx = -speed / 3;
        for (let tick = 0; tick < 300; tick++) {
            // a가 b를 오른쪽 벽으로 몰아붙인다.
            a.x += 8.96;
            a.y += tick % 2 === 0 ? 5 : -3;
            for (let i = 0; i < GAMEPLAY.PLAYER_COLLISION_ITERATIONS; i++) {
                resolvePlayerCollisions(world.players);
                for (const player of world.players) Object.assign(player, resolveStatic(world.map, player.x, player.y, RADIUS, storm));
            }
            assert.ok(concealedAll(world), `speed=${speed} tick=${tick} a=(${a.x}, ${a.y}) b=(${b.x}, ${b.y})`);
        }
    }
});
