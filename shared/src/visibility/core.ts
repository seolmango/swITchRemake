/**
 * 시야 판정. 서버의 스냅샷 검열과 리플레이의 개인 시점 재구성이 이 함수 하나를 공유한다.
 *
 * 순수 함수다. 소켓, Phaser, 방 객체를 모른다. 같은 입력에 항상 같은 결과를 낸다.
 *
 * ## 모델
 *
 * 레거시(레거시 `RenderingManager.js:285-327`)의 판정을 서버로 옮긴 것이다.
 * 다만 레거시는 **클라이언트가** 이 계산을 했고, 그래서 모든 플레이어 좌표가 이미 클라이언트에
 * 도착해 있었다. 렌더링만 안 했을 뿐 메모리를 뜯으면 전부 보였다. 이 함수를 서버에서 돌리고
 * 결과에 없는 플레이어를 아예 전송하지 않는 것이 그 취약점을 없애는 방법이다.
 *
 * 판정은 세 단계다.
 *
 *  1. **뷰포트 컬링** — 시야는 원이 아니라 16:9 사각형이다. 화면에 안 들어오면 안 보낸다.
 *     원으로 하면 화면 구석에 있어야 할 플레이어가 사라진다.
 *  2. **은신** — 몸의 중심이 은신 타일(수풀·연막) 위에 있고, 화면에 그려지는 몸이 트인 칸(바닥)에
 *     조금도 걸치지 않으면 숨은 것이다. 벽과 맵 밖은 몸이 들어갈 수 없는 곳이라 걸침으로 치지 않는다.
 *  3. **근접 노출** — 숨어 있어도 아주 가까이 붙으면 보인다. 레거시의 21칸 창을 그대로 쓴다.
 *     이게 없으면 수풀에 들어간 순간 완전 무적이 된다.
 *
 * **벽은 시야를 막지 않는다.** 레거시도 그랬고, 벽 차폐를 넣으면 은신 시스템과 역할이 겹친다.
 */

import { TilePhysics } from '../protocol/constants';
import type { VisibilityActor, VisibilityResult, VisibilityWorld } from './types';

/** 이 값들이 바뀌면 `VISIBILITY_CORE_VERSION`을 올린다. 판정 결과가 달라지기 때문이다. */
export const VISIBILITY = Object.freeze({
    /** 시야 사각형의 세로/가로 비. 16:9. */
    ASPECT: 9 / 16,
    /** 근접 노출 창. 레거시의 `|dx|+|dy| < 4 && |dx| < 3 && |dy| < 3`과 같다. 타일 21칸. */
    REVEAL_MANHATTAN: 4,
    REVEAL_AXIS: 3,
    /** 근접 창 안의 은신 타일을 이만큼 비치게 한다. 0이면 완전 투명. */
    NEARBY_CONCEALMENT_ALPHA: 0.45,
    /**
     * 은신을 판정할 때의 몸 반지름 / 충돌 반지름. 충돌 원은 0.4타일이지만 화면의 몸(채움)은 0.375타일
     * (클라이언트 `PLAYER.radius`)이다. 충돌 원으로 재면 눈에는 수풀 안에 다 들어갔는데 노출된다.
     * 외곽선은 채움 바깥으로 살짝 나가지만 장식이므로 채움을 기준으로 한다.
     */
    CONCEAL_BODY_RADIUS_RATIO: 0.375 / 0.4,
});

/**
 * 은신 판정에서 타일이 하는 역할.
 *  - `cover`: 몸을 가린다.
 *  - `solid`: 몸이 들어갈 수 없다(서버 `static-collision`의 `isSolid`와 같은 뜻). 걸침으로 치지 않는다.
 *  - `open`: 몸이 걸치면 드러난다.
 *
 * `Record`라서 타일 종류가 늘면 여기서 타입 오류가 난다.
 */
const TILE_ROLE: Readonly<Record<TilePhysics, 'cover' | 'solid' | 'open'>> = {
    [TilePhysics.Floor]: 'open',
    [TilePhysics.Wall]: 'solid',
    [TilePhysics.Bush]: 'cover',
    [TilePhysics.Gas]: 'cover',
};

function isConcealmentTile(physics: TilePhysics | undefined): boolean {
    return physics !== undefined && TILE_ROLE[physics] === 'cover';
}

/**
 * 원이 타일 AABB와 겹치는가. closest point 방식이라 모서리 충돌도 같은 식으로 처리된다.
 * 벽 충돌 판정과 같은 계산이며, 여기서는 "트인 칸에 몸이 걸쳤는가"를 볼 때 쓴다.
 */
function circleOverlapsTile(cx: number, cy: number, r: number, tx: number, ty: number, size: number): boolean {
    const left = tx * size;
    const top = ty * size;
    const nearestX = Math.max(left, Math.min(cx, left + size));
    const nearestY = Math.max(top, Math.min(cy, top + size));
    const dx = cx - nearestX;
    const dy = cy - nearestY;
    return dx * dx + dy * dy < r * r;
}

/**
 * 플레이어가 은신 상태인가.
 *
 * 두 조건을 모두 만족해야 한다.
 *
 *  1. 몸의 중심이 은신 타일 위에 있다. 중심이 바닥·벽·맵 밖이면 노출이다.
 *  2. 그려지는 몸(`CONCEAL_BODY_RADIUS_RATIO`)이 걸치는 트인 칸이 없다.
 *
 * 벽과 맵 밖은 2에서 보지 않는다. 충돌이 원을 벽에 정확히 접하게 밀어내므로 부동소수점 오차만으로
 * "벽에 걸쳤다"가 되고, 플레이어끼리 벽 앞에서 밀면 몇 px 파고들기도 한다. 어느 쪽도 몸이 드러난 것은
 * 아니다. 자기장이 벽을 부숴 바닥이 되면 그때부터는 트인 칸이다.
 *
 * 레거시는 이 판정을 인접 타일 조건 분기 열댓 개로 근사했는데, 원-타일 겹침으로 바꾸면 같은 의도를
 * 훨씬 짧게 표현할 수 있고 모서리 케이스가 저절로 맞는다.
 */
export function isConcealed(world: VisibilityWorld, actor: VisibilityActor): boolean {
    const { tileSize, cols, rows, tiles } = world;
    // 맵 밖 좌표는 `tiles`에서 undefined가 나오므로 여기서 함께 걸러진다.
    if (!isConcealmentTile(tiles[Math.floor(actor.y / tileSize)]?.[Math.floor(actor.x / tileSize)])) return false;

    const radius = actor.radius * VISIBILITY.CONCEAL_BODY_RADIUS_RATIO;
    const minTx = Math.max(0, Math.floor((actor.x - radius) / tileSize));
    const maxTx = Math.min(cols - 1, Math.floor((actor.x + radius) / tileSize));
    const minTy = Math.max(0, Math.floor((actor.y - radius) / tileSize));
    const maxTy = Math.min(rows - 1, Math.floor((actor.y + radius) / tileSize));

    for (let ty = minTy; ty <= maxTy; ty++) {
        for (let tx = minTx; tx <= maxTx; tx++) {
            const physics = tiles[ty]?.[tx];
            if (physics === undefined || TILE_ROLE[physics] !== 'open') continue;
            if (circleOverlapsTile(actor.x, actor.y, radius, tx, ty, tileSize)) return false;
        }
    }
    return true;
}

/** 레거시의 21칸 창. 타일 인덱스 기준이라 픽셀 거리가 아니라 칸 수로 센다. */
function withinRevealWindow(world: VisibilityWorld, a: VisibilityActor, b: VisibilityActor): boolean {
    const ax = Math.floor(a.x / world.tileSize);
    const ay = Math.floor(a.y / world.tileSize);
    const bx = Math.floor(b.x / world.tileSize);
    const by = Math.floor(b.y / world.tileSize);
    const dx = Math.abs(ax - bx);
    const dy = Math.abs(ay - by);
    return dx + dy < VISIBILITY.REVEAL_MANHATTAN && dx < VISIBILITY.REVEAL_AXIS && dy < VISIBILITY.REVEAL_AXIS;
}

/** 시야 사각형 안에 들어오는가. `sightRange`는 가로 폭(px)이고 세로는 16:9로 파생된다. */
function withinViewport(viewer: VisibilityActor, target: VisibilityActor): boolean {
    const halfW = viewer.sightRange / 2 + target.radius;
    const halfH = (viewer.sightRange * VISIBILITY.ASPECT) / 2 + target.radius;
    return Math.abs(target.x - viewer.x) <= halfW && Math.abs(target.y - viewer.y) <= halfH;
}

/**
 * 대상 하나에 대한 판정. 목록을 만드는 쪽과 한 명만 묻는 쪽이 같은 규칙을 봐야 한다.
 *
 * 규칙이 두 벌이 되면 한쪽만 고쳐지고, 그때 생기는 구멍은 "스냅샷에는 안 나오는데 다른
 * 메시지로는 새는" 모양이라 눈에 잘 띄지 않는다.
 */
function sees(world: VisibilityWorld, viewer: VisibilityActor, target: VisibilityActor): boolean {
    if (!target.alive) return false;
    // 자기 자신은 수풀 안에 있어도 늘 보인다. 반투명으로 그려 숨어 있음을 알린다.
    if (target.playerId === viewer.playerId) return true;
    if (!withinViewport(viewer, target)) return false;
    if (isConcealed(world, target)) return withinRevealWindow(world, viewer, target);
    return true;
}

/**
 * 뷰어가 이 플레이어를 보는가.
 *
 * 스냅샷 밖으로 나가는 연출 메시지(점멸 자취, 스킬 범위 원)가 좌표를 싣기 때문에 필요하다.
 * 그것을 방 전체로 뿌리면 스냅샷에서 지운 위치가 그 경로로 그대로 새어 나간다.
 */
export function canSeePlayer(world: VisibilityWorld, viewerId: number, targetId: number): boolean {
    const viewer = world.players.find((p) => p.playerId === viewerId);
    const target = world.players.find((p) => p.playerId === targetId);
    return viewer !== undefined && target !== undefined && sees(world, viewer, target);
}

/**
 * 한 뷰어가 무엇을 보는지 계산한다.
 *
 * 관전자와 리플레이 전지적 모드는 이 함수를 부르지 않고 전원을 그대로 쓴다. 즉 "검열하지 않는다"는
 * 판단은 호출하는 쪽 책임이고, 이 함수는 검열 여부를 스스로 정하지 않는다.
 */
export function computeVisibility(world: VisibilityWorld, viewerId: number): VisibilityResult {
    const viewer = world.players.find((p) => p.playerId === viewerId);
    if (!viewer) return { visiblePlayerIds: [], obscuredPlayerIds: [], tileAlphas: [] };

    const visiblePlayerIds: number[] = [];
    const obscuredPlayerIds: number[] = [];

    for (const target of world.players) {
        if (!sees(world, viewer, target)) continue;
        visiblePlayerIds.push(target.playerId);
        // 보이지만 수풀 안이다. 클라이언트는 이걸 반투명으로 그린다.
        if (isConcealed(world, target)) obscuredPlayerIds.push(target.playerId);
    }

    return { visiblePlayerIds, obscuredPlayerIds, tileAlphas: nearbyConcealmentTiles(world, viewer) };
}

/**
 * 뷰어 근처의 은신 타일을 비치게 만든다. 목록에 없는 타일은 불투명이며, 누적이 아니라 전량 교체다.
 *
 * 근접 노출 창과 같은 범위를 쓴다. 숨은 사람이 보이기 시작하는 거리와 수풀이 비치기 시작하는 거리가
 * 다르면 "분명 보이는데 수풀에 가려 안 보이는" 상태가 생긴다.
 */
function nearbyConcealmentTiles(
    world: VisibilityWorld,
    viewer: VisibilityActor,
): { x: number; y: number; alpha: number }[] {
    const out: { x: number; y: number; alpha: number }[] = [];
    const vx = Math.floor(viewer.x / world.tileSize);
    const vy = Math.floor(viewer.y / world.tileSize);
    const reach = VISIBILITY.REVEAL_AXIS - 1;

    for (let dy = -reach; dy <= reach; dy++) {
        for (let dx = -reach; dx <= reach; dx++) {
            if (Math.abs(dx) + Math.abs(dy) >= VISIBILITY.REVEAL_MANHATTAN) continue;
            const tx = vx + dx;
            const ty = vy + dy;
            if (tx < 0 || ty < 0 || tx >= world.cols || ty >= world.rows) continue;
            if (!isConcealmentTile(world.tiles[ty]?.[tx])) continue;
            out.push({ x: tx, y: ty, alpha: VISIBILITY.NEARBY_CONCEALMENT_ALPHA });
        }
    }
    return out;
}
