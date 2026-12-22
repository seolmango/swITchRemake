import assert from 'node:assert/strict';
import { test } from 'node:test';

import { TilePhysics } from '../protocol/constants';
import { computeVisibility, isConcealed, VISIBILITY } from './core';
import { packVisibleMask, unpackVisibleMask, type VisibilityActor, type VisibilityWorld } from './types';

const TILE = 256;
const RADIUS = 102;

/** `.` 바닥 · `#` 벽 · `b` 수풀 · `g` 연막 */
function world(rows: readonly string[], players: VisibilityActor[]): VisibilityWorld {
    const tiles = rows.map((row) => [...row].map((ch) => {
        switch (ch) {
            case '#': return TilePhysics.Wall;
            case 'b': return TilePhysics.Bush;
            case 'g': return TilePhysics.Gas;
            default: return TilePhysics.Floor;
        }
    }));
    return { cols: tiles[0]?.length ?? 0, rows: tiles.length, tileSize: TILE, tiles, players };
}

function at(playerId: number, tileX: number, tileY: number, offset = { x: 0, y: 0 }): VisibilityActor {
    return {
        playerId,
        x: (tileX + 0.5) * TILE + offset.x,
        y: (tileY + 0.5) * TILE + offset.y,
        radius: RADIUS,
        sightRange: 16 * TILE,
        alive: true,
    };
}

const OPEN = ['.........', '.........', '.........', '.........', '.........'];

test('트인 곳의 플레이어는 서로 보인다', () => {
    const w = world(OPEN, [at(1, 1, 2), at(2, 3, 2)]);
    const r = computeVisibility(w, 1);
    assert.deepEqual([...r.visiblePlayerIds].sort(), [1, 2]);
    assert.deepEqual(r.obscuredPlayerIds, []);
});

test('수풀 한가운데 있으면 은신이다', () => {
    const w = world(['bbb', 'bbb', 'bbb'], [at(1, 1, 1)]);
    assert.equal(isConcealed(w, w.players[0]!), true);
});

/** 화면에 그려지는 몸의 반지름. */
const BODY = RADIUS * VISIBILITY.CONCEAL_BODY_RADIUS_RATIO;

/** 좌표를 직접 지정한 플레이어의 은신 여부. */
function concealedAt(rows: readonly string[], x: number, y: number): boolean {
    const w = world(rows, [{ ...at(1, 0, 0), x, y }]);
    return isConcealed(w, w.players[0]!);
}

test('몸이 수풀 밖 바닥으로 조금이라도 삐져나오면 은신이 아니다', () => {
    const rows = ['.b.', '.b.', '.b.'];
    const y = 1.5 * TILE;
    assert.equal(concealedAt(rows, 2 * TILE - BODY + 1, y), false, '수풀 가장자리에 걸쳤는데 은신 처리됐다');
    assert.equal(concealedAt(rows, TILE + BODY - 1, y), false);
});

test('그려지는 몸이 수풀 안에 다 들어가면 충돌 원이 조금 걸쳐도 은신이다', () => {
    const rows = ['.b.', '.b.', '.b.'];
    const y = 1.5 * TILE;
    assert.ok(BODY < RADIUS);
    assert.equal(concealedAt(rows, 2 * TILE - BODY, y), true);
    assert.equal(concealedAt(rows, TILE + BODY, y), true);
});

test('벽에 붙거나 몇 px 파고들어도 은신이 유지된다', () => {
    const rows = ['###', '#b#', '###'];
    for (const depth of [0, 1e-9, 1, 8, 40]) {
        const near = TILE + RADIUS - depth;
        const far = 2 * TILE - RADIUS + depth;
        const mid = 1.5 * TILE;
        for (const [x, y] of [[near, near], [near, far], [far, near], [far, far], [near, mid], [mid, far]]) {
            assert.equal(concealedAt(rows, x!, y!), true, `파고든 깊이 ${depth}`);
        }
    }
});

test('폭 1칸짜리 수풀 통로에서는 벽에 붙어도 은신이다', () => {
    const rows = ['###', 'bbb', '###'];
    assert.equal(concealedAt(rows, TILE, TILE + RADIUS), true);
    assert.equal(concealedAt(rows, 2 * TILE, 2 * TILE - RADIUS), true);
});

test('벽 모서리 옆 대각선 바닥에 걸치면 노출이다', () => {
    // (2,0)만 바닥. 몸이 수풀 칸의 오른쪽 위 모서리에 걸친다.
    const rows = ['#b.', '#b#', '###'];
    assert.equal(concealedAt(rows, 2 * TILE - 40, TILE + 40), false);
    assert.equal(concealedAt(rows, 2 * TILE - RADIUS, TILE + RADIUS), true);
});

test('벽이 부서져 바닥이 되면 그때부터는 걸침이다', () => {
    const x = 2 * TILE - 40;
    const y = 1.5 * TILE;
    assert.equal(concealedAt(['###', '#b#', '###'], x, y), true);
    assert.equal(concealedAt(['###', '#b.', '###'], x, y), false);
});

test('연막이 걷혀 바닥이 되면 노출이다', () => {
    assert.equal(concealedAt(['###', '#g#', '###'], 1.5 * TILE, 1.5 * TILE), true);
    assert.equal(concealedAt(['###', '#.#', '###'], 1.5 * TILE, 1.5 * TILE), false);
});

test('중심이 벽·바닥·맵 밖이면 은신이 아니다', () => {
    const rows = ['bbb', 'b#b', 'bb.'];
    assert.equal(concealedAt(rows, 1.5 * TILE, 1.5 * TILE), false, '벽 속');
    assert.equal(concealedAt(rows, 2.5 * TILE, 2.5 * TILE), false, '바닥');
    for (const [x, y] of [[-1, 10], [10, -1], [3 * TILE, 10], [10, 3 * TILE]]) {
        assert.equal(concealedAt(rows, x!, y!), false, '맵 밖');
    }
});

test('연막도 수풀과 같이 은신 타일이다', () => {
    const w = world(['ggg', 'ggg', 'ggg'], [at(1, 1, 1)]);
    assert.equal(isConcealed(w, w.players[0]!), true);
});

test('맵 경계는 벽처럼 다뤄 붙어 있어도 은신이 유지된다', () => {
    const rows = ['bb', 'bb'];
    assert.equal(concealedAt(rows, RADIUS, RADIUS), true);
    assert.equal(concealedAt(rows, 2 * TILE - RADIUS + 4, TILE), true);
});

test('멀리 있는 은신 플레이어는 아예 전송 대상이 아니다', () => {
    const rows = [
        '.........',
        '.........',
        '....bbb..',
        '....bbb..',
        '....bbb..',
        '.........',
    ];
    const w = world(rows, [at(1, 0, 0), at(2, 5, 3)]);
    const r = computeVisibility(w, 1);
    assert.ok(!r.visiblePlayerIds.includes(2), '숨은 사람이 먼 거리에서 보였다');
});

test('가까이 붙으면 은신한 플레이어도 보이고 obscured로 표시된다', () => {
    const rows = [
        '.........',
        '.........',
        '....bbb..',
        '....bbb..',
        '....bbb..',
        '.........',
    ];
    const w = world(rows, [at(1, 4, 2), at(2, 5, 3)]);
    const r = computeVisibility(w, 1);
    assert.ok(r.visiblePlayerIds.includes(2), '바로 옆인데 안 보였다');
    assert.ok(r.obscuredPlayerIds.includes(2), 'obscured 표시가 빠졌다');
});

test('근접 노출 창은 레거시와 같은 21칸이다', () => {
    let count = 0;
    const reach = VISIBILITY.REVEAL_AXIS - 1;
    for (let dy = -reach; dy <= reach; dy++) {
        for (let dx = -reach; dx <= reach; dx++) {
            if (Math.abs(dx) + Math.abs(dy) < VISIBILITY.REVEAL_MANHATTAN) count++;
        }
    }
    assert.equal(count, 21);
});

test('자기 자신은 수풀에 있어도 보이고 obscured로 표시된다', () => {
    const w = world(['bbb', 'bbb', 'bbb'], [at(1, 1, 1)]);
    const r = computeVisibility(w, 1);
    assert.deepEqual(r.visiblePlayerIds, [1]);
    assert.deepEqual(r.obscuredPlayerIds, [1], '내가 숨어 있다는 걸 나는 알아야 한다');
});

test('시야는 원이 아니라 16:9 사각형이다', () => {
    const wide = world(OPEN, [at(1, 0, 0), at(2, 0, 0)]);
    const viewer = wide.players[0]!;
    const target = wide.players[1]!;

    // 가로로는 시야 폭의 절반 바로 안쪽
    target.x = viewer.x + viewer.sightRange / 2 - 1;
    target.y = viewer.y;
    assert.ok(computeVisibility(wide, 1).visiblePlayerIds.includes(2), '가로 끝이 잘렸다');

    // 같은 거리를 세로로 두면 화면 밖이다
    target.x = viewer.x;
    target.y = viewer.y + viewer.sightRange / 2 - 1;
    assert.ok(!computeVisibility(wide, 1).visiblePlayerIds.includes(2), '세로가 가로만큼 넓으면 안 된다');
});

test('벽은 시야를 막지 않는다', () => {
    // 레거시와 같은 동작이다. 벽 차폐를 넣으면 은신 시스템과 역할이 겹친다.
    const w = world(['.#.', '.#.', '.#.'], [at(1, 0, 1), at(2, 2, 1)]);
    assert.ok(computeVisibility(w, 1).visiblePlayerIds.includes(2));
});

test('탈락한 플레이어는 전송 대상이 아니다', () => {
    const w = world(OPEN, [at(1, 1, 2), { ...at(2, 3, 2), alive: false }]);
    assert.deepEqual(computeVisibility(w, 1).visiblePlayerIds, [1]);
});

test('근처 은신 타일만 비치게 보낸다', () => {
    const rows = [
        'b........',
        '.........',
        '...bb....',
        '...bb....',
        '.........',
    ];
    const w = world(rows, [at(1, 3, 2)]);
    const alphas = computeVisibility(w, 1).tileAlphas;

    assert.ok(alphas.some((t) => t.x === 3 && t.y === 2), '발밑 수풀이 빠졌다');
    assert.ok(!alphas.some((t) => t.x === 0 && t.y === 0), '먼 수풀까지 보내면 트래픽만 늘고 정보가 샌다');
    assert.ok(alphas.every((t) => t.alpha > 0 && t.alpha < 1));
});

test('없는 뷰어를 물으면 빈 결과가 나온다', () => {
    const w = world(OPEN, [at(1, 1, 1)]);
    const r = computeVisibility(w, 99);
    assert.deepEqual(r.visiblePlayerIds, []);
    assert.deepEqual(r.tileAlphas, []);
});

test('시야 bitmask 왕복', () => {
    assert.equal(packVisibleMask([0, 3, 7]), 0b10001001);
    assert.deepEqual(unpackVisibleMask(0b10001001), [0, 3, 7]);
    assert.deepEqual(unpackVisibleMask(packVisibleMask([1, 2])), [1, 2]);
});

test('같은 입력에 항상 같은 결과를 낸다', () => {
    const rows = ['..bb..', '..bb..', '......'];
    const build = () => world(rows, [at(1, 0, 0), at(2, 2, 0), at(3, 5, 2)]);
    const a = JSON.stringify(computeVisibility(build(), 1));
    const b = JSON.stringify(computeVisibility(build(), 1));
    assert.equal(a, b);
});
