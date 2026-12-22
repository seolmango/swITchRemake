import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TilePhysics, type MapView } from '../types.ts';
import { TILE_SIZE } from '../constants.ts';
import { MapLayer } from './MapLayer.ts';
import { DEPTH } from './depth.ts';
import { traceRegionOutlines } from './regionOutline.ts';
import type { MapTimeline } from './smokeSchedule.ts';

type Point = [number, number];
interface Shape { points: Point[]; alpha: number }

/** Records the filled geometry of every graphics object. */
function harness() {
    const objects: { depth: number; shapes: Shape[]; destroyed: boolean }[] = [];
    const scene = {
        add: {
            graphics: () => {
                const state = { depth: 0, shapes: [] as Shape[], destroyed: false };
                objects.push(state);
                let path: Point[] = [];
                let alpha = 1;
                const calls: Record<string, (...args: number[]) => void> = {
                    setDepth: (depth) => { state.depth = depth!; },
                    destroy: () => { state.destroyed = true; },
                    clear: () => { state.shapes = []; path = []; },
                    fillStyle: (_color, a) => { alpha = a!; },
                    fillRect: (x, y, w, h) => {
                        state.shapes.push({ points: [[x!, y!], [x! + w!, y!], [x! + w!, y! + h!], [x!, y! + h!]], alpha });
                    },
                    beginPath: () => { path = []; },
                    moveTo: (x, y) => { path = [[x!, y!]]; },
                    lineTo: (x, y) => { path.push([x!, y!]); },
                    fillPath: () => { state.shapes.push({ points: path, alpha }); },
                };
                const gfx: Record<string, unknown> = new Proxy({}, {
                    get: (_, name) => (...args: number[]) => { calls[name as string]?.(...args); return gfx; },
                });
                return gfx;
            },
            blitter: () => ({ setDepth() { return this; }, clear() {}, destroy() {}, create: () => ({ alpha: 1 }) }),
        },
        textures: { createCanvas: () => null, remove() {} },
    };
    const layer = new MapLayer(scene as never, 0);
    const shapesAt = (depth: number) => objects.filter((o) => o.depth === depth && !o.destroyed).flatMap((o) => o.shapes);
    return { layer, grass: () => shapesAt(DEPTH.grass), smoke: () => shapesAt(DEPTH.smoke) };
}

const inside = (x: number, y: number, polygon: readonly Point[]): boolean => {
    let hit = false;
    for (let i = 0, j = polygon.length - 1; i < polygon.length; j = i++) {
        const [ax, ay] = polygon[i]!, [bx, by] = polygon[j]!;
        if ((ay > y) !== (by > y) && x < ((bx - ax) * (y - ay)) / (by - ay) + ax) hit = !hit;
    }
    return hit;
};

/** Sample offsets within a tile: centre, edge midpoints, corners. Slightly off-axis to avoid vertices. */
const NEAR = 1.3, FAR = TILE_SIZE - 1.7, MID = TILE_SIZE / 2 + 0.37;
const SAMPLES = [NEAR, MID, FAR].flatMap((dx) => [NEAR, MID, FAR].map((dy) => [dx, dy] as const));

/**
 * Every sample point of every cell: covered exactly once, at that tile's alpha, if the cell is in the
 * set — except the tips of the silhouette's rounded corners — and never otherwise.
 */
function assertCoverage(
    shapes: readonly Shape[],
    map: MapView,
    physics: TilePhysics,
    alphaOf: (x: number, y: number) => number,
    label: string,
): void {
    const byCell = new Map<string, Shape[]>();
    for (const shape of shapes) {
        // Each piece lies within one cell, so its bounding-box centre names it.
        const xs = shape.points.map((p) => p[0]), ys = shape.points.map((p) => p[1]);
        const cell = (values: number[]) => Math.floor((Math.min(...values) + Math.max(...values)) / 2 / TILE_SIZE);
        expect(Math.max(...xs) - Math.min(...xs), label).toBeLessThanOrEqual(TILE_SIZE + 1e-6);
        expect(Math.max(...ys) - Math.min(...ys), label).toBeLessThanOrEqual(TILE_SIZE + 1e-6);
        const key = `${cell(xs)},${cell(ys)}`;
        byCell.set(key, [...(byCell.get(key) ?? []), shape]);
    }
    const has = (x: number, y: number) => map.tiles[y]?.[x] === physics;
    for (let y = 0; y < map.rows; y++) {
        for (let x = 0; x < map.cols; x++) {
            const own = byCell.get(`${x},${y}`) ?? [];
            const expected = has(x, y) ? alphaOf(x, y) : 0;
            if (expected === 0) {
                if (own.length > 0) expect.fail(`${label}: cell ${x},${y} must be empty`);
                continue;
            }
            for (const [dx, dy] of SAMPLES) {
                const sx = dx === MID ? 0 : dx === NEAR ? -1 : 1;
                const sy = dy === MID ? 0 : dy === NEAR ? -1 : 1;
                const cutOff = sx !== 0 && sy !== 0 && !has(x + sx, y) && !has(x, y + sy);
                const covering = own.filter((s) => inside(x * TILE_SIZE + dx, y * TILE_SIZE + dy, s.points));
                if (covering.length !== (cutOff ? 0 : 1) || (!cutOff && covering[0]!.alpha !== expected)) {
                    expect.fail(`${label}: cell ${x},${y} +${dx},${dy} covered ${covering.length} times`);
                }
            }
        }
    }
}

function check(map: MapView, alphas: { x: number; y: number; alpha: number }[], label: string, fake = harness()): void {
    fake.layer.load(map);
    fake.layer.setTileAlphas(alphas);
    fake.layer.update(0, { minX: 0, minY: 0, maxX: map.cols * TILE_SIZE, maxY: map.rows * TILE_SIZE });
    const lookup = new Map(alphas.map((a) => [`${a.x},${a.y}`, a.alpha]));
    const alphaOf = (x: number, y: number) => lookup.get(`${x},${y}`) ?? 1;
    assertCoverage(fake.smoke(), map, TilePhysics.Gas, alphaOf, `${label} smoke`);
    assertCoverage(fake.grass(), map, TilePhysics.Bush, alphaOf, `${label} grass`);
}

const mapOf = (tiles: number[][]): MapView => ({ cols: tiles[0]!.length, rows: tiles.length, tiles: tiles as MapView['tiles'] });
const G = TilePhysics.Gas, B = TilePhysics.Bush;

describe.each([['smoke', G], ['grass', B]] as const)('%s fill leaves holes open', (_name, v) => {
    const ring = (size: number) => Array.from({ length: size }, (_, y) => Array.from({ length: size }, (_, x) =>
        (x === 0 || y === 0 || x === size - 1 || y === size - 1 ? v : 0)));

    it('single, L-shaped and several holes, and an island inside a hole', () => {
        check(mapOf(ring(3)), [], 'single hole');
        const lHole = ring(5);
        lHole[2]![2] = lHole[2]![3] = v;
        check(mapOf(lHole), [], 'L hole');
        check(mapOf([[v, v, v, v, v], [v, 0, v, 0, v], [v, v, v, v, v], [v, 0, v, 0, v], [v, v, v, v, v]]), [], 'four holes');
        const island = ring(5);
        island[2]![2] = v;
        check(mapOf(island), [], 'island');
    });

    it('gives the see-through pocket its own alpha only, also deep inside a cloud', () => {
        const solid = mapOf(Array.from({ length: 5 }, () => Array<number>(5).fill(v)));
        check(solid, [{ x: 2, y: 2, alpha: 0.5 }, { x: 2, y: 3, alpha: 0.25 }], 'pocket');
        check(solid, [{ x: 2, y: 2, alpha: 0 }], 'fully clear');
    });
});

describe('concealment fill over many layouts', () => {
    it('covers random smoke and grass tiles exactly once, with random see-through tiles', () => {
        let state = 12345;
        const random = () => (state = (state * 48271) % 2147483647) / 2147483647;
        for (let round = 0; round < 300; round++) {
            const density = 0.3 + random() * 0.6;
            const tiles = Array.from({ length: 7 }, () => Array.from({ length: 7 }, () =>
                (random() < density ? (random() < 0.5 ? G : B) : 0)));
            const alphas = Array.from({ length: round % 2 ? 8 : 0 }, () => ({
                x: Math.floor(random() * 7), y: Math.floor(random() * 7), alpha: [0, 0.25, 0.5, 1][Math.floor(random() * 4)]!,
            }));
            check(mapOf(tiles), [...new Map(alphas.map((a) => [`${a.x},${a.y}`, a])).values()], `round ${round}`);
        }
    });

    /** Fill and outline come from different code; a rounded corner in one must be rounded in the other. */
    it('rounds exactly the corners the outline rounds', () => {
        for (let mask = 0; mask < 4096; mask++) {
            const tiles = Array.from({ length: 12 }, (_, i) => i).filter((i) => mask & (1 << i)).map((i) => [i % 4, Math.floor(i / 4)] as const);
            const set = new Set(tiles.map(([x, y]) => `${x},${y}`));
            const tips = tiles.flatMap(([x, y]) => [-1, 1].flatMap((dx) => [-1, 1]
                .filter((dy) => !set.has(`${x + dx},${y}`) && !set.has(`${x},${y + dy}`))
                .map((dy) => `${x + (dx + 1) / 2},${y + (dy + 1) / 2}`)));
            const convex = traceRegionOutlines(tiles).flatMap((loop) => loop.flatMap((p, i) => {
                const prev = loop[(i - 1 + loop.length) % loop.length]!, next = loop[(i + 1) % loop.length]!;
                const cross = (p[0] - prev[0]) * (next[1] - p[1]) - (p[1] - prev[1]) * (next[0] - p[0]);
                return cross > 0 ? [`${p[0]},${p[1]}`] : [];
            }));
            expect(convex.sort(), `mask ${mask}`).toEqual(tips.sort());
        }
    });

    const bundle = JSON.parse(readFileSync(
        fileURLToPath(new URL('../../../../server-game/maps/server_maps.json', import.meta.url)), 'utf8',
    )) as { maps: Record<string, { initial_map: number[][]; timeline: MapTimeline }> };

    it.each(Object.keys(bundle.maps))('every layout of %s across its timeline', (mapId) => {
        const map = bundle.maps[mapId]!;
        const tiles = map.initial_map.map((row) => [...row]);
        const seen = new Set<string>();
        const fake = harness();
        const visit = (tick: number) => {
            const signature = tiles.map((row) => row.map((t) => (t === G || t === B ? t : 0)).join('')).join('|');
            if (seen.has(signature)) return;
            seen.add(signature);
            check(mapOf(tiles.map((row) => [...row])), [], `${mapId} tick ${tick}`, fake);
        };
        visit(0);
        for (const tick of Object.keys(map.timeline).map(Number).sort((a, b) => a - b)) {
            for (const [x, y, physics] of map.timeline[tick]!) tiles[y]![x] = physics;
            visit(tick);
        }
        expect(seen.size).toBeGreaterThan(0);
    }, 60_000);
});
