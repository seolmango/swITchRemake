import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { TilePhysics, type MapView } from '../types.ts';
import { TILE_SIZE } from '../constants.ts';
import { buildSmokeSchedule, type MapTimeline } from './smokeSchedule.ts';
import { buildRegions } from './regions.ts';
import { MapLayer } from './MapLayer.ts';

const bundle = JSON.parse(readFileSync(
    fileURLToPath(new URL('../../../../server-game/maps/server_maps.json', import.meta.url)), 'utf8',
)) as { maps: Record<string, { initial_map: number[][]; timeline: MapTimeline }> };

/** The tile grid as the server has it after applying tick `tick`. */
function tilesAt(mapId: string, tick: number): number[][] {
    const map = bundle.maps[mapId]!;
    const tiles = map.initial_map.map((row) => [...row]);
    for (const t of Object.keys(map.timeline).map(Number).sort((a, b) => a - b)) {
        if (t > tick) break;
        for (const [x, y, physics] of map.timeline[t]!) tiles[y]![x] = physics;
    }
    return tiles;
}

const viewAt = (mapId: string, tick: number): MapView => {
    const tiles = tilesAt(mapId, tick);
    return { cols: tiles.length, rows: tiles.length, tiles: tiles as MapView['tiles'] };
};

const scheduleOf = (mapId: string) => buildSmokeSchedule(bundle.maps[mapId]!.initial_map, bundle.maps[mapId]!.timeline);

/** [map, appearance tick, last tick any of that wave is left]. */
const WAVES = [
    ['Grove', 1080, 1800], ['Grove', 2700, 3480],
    ['BattleField', 500, 2304],
    ['Quarters', 1680, 1920],
] as const;

describe('smoke schedule on the shipped maps', () => {
    it.each(WAVES)('%s gas from tick %i runs full → empty by tick %i', (mapId, born, gone) => {
        const schedule = scheduleOf(mapId);
        const regions = buildRegions(viewAt(mapId, born), TilePhysics.Gas);
        expect(regions.length).toBeGreaterThan(0);
        const ends = regions.map((region) => {
            expect(schedule.remainingAt(region.tiles, born)).toBe(1);
            // The region's own end is its last gas tile's.
            let end = born;
            while (region.tiles.some(([x, y]) => tilesAt(mapId, end)[y]![x] === TilePhysics.Gas)) {
                end = Math.min(...Object.keys(bundle.maps[mapId]!.timeline).map(Number).filter((t) => t > end));
            }
            const middle = born + Math.floor((end - born) / 2);
            expect(schedule.remainingAt(region.tiles, middle)).toBeCloseTo((end - middle) / (end - born), 10);
            expect(schedule.remainingAt(region.tiles, end - 1)).toBeCloseTo(1 / (end - born), 10);
            expect(schedule.remainingAt(region.tiles, end)).toBeNull();
            return end;
        });
        expect(Math.max(...ends)).toBe(gone);
    });

    it.each(['Grove', 'BattleField', 'Quarters'])('%s gauges never move up as tiles peel off', (mapId) => {
        const schedule = scheduleOf(mapId);
        let previous = new Map<string, number>();
        for (let tick = 1; tick <= 4200; tick += 4) {
            const next = new Map<string, number>();
            for (const region of buildRegions(viewAt(mapId, tick), TilePhysics.Gas)) {
                const value = schedule.remainingAt(region.tiles, tick)!;
                for (const [x, y] of region.tiles) {
                    const before = previous.get(`${x},${y}`);
                    if (before !== undefined) expect(value).toBeLessThanOrEqual(before);
                    next.set(`${x},${y}`, value);
                }
            }
            previous = next;
        }
    });
});

describe('smoke schedule edge cases', () => {
    const empty = [[0, 0, 0]];

    it('hides the gauge for gas that never ends', () => {
        const schedule = buildSmokeSchedule([[3, 0, 0]], { 10: [[2, 0, 3]] });
        expect(schedule.remainingAt([[0, 0]], 500)).toBeNull();
        expect(schedule.remainingAt([[2, 0]], 500)).toBeNull();
        // TrainingGround's gas is there from the start and training rooms run no timeline.
        const training = buildSmokeSchedule(bundle.maps['TrainingGround']!.initial_map, {});
        for (const region of buildRegions({ ...viewAt('TrainingGround', 0) }, TilePhysics.Gas)) {
            expect(training.remainingAt(region.tiles, 100)).toBeNull();
        }
    });

    it('measures gas present from tick 0 from tick 0', () => {
        expect(buildSmokeSchedule([[3]], { 100: [[0, 0, 0]] }).remainingAt([[0, 0]], 25)).toBe(0.75);
    });

    it('restarts for a tile gassed again', () => {
        const schedule = buildSmokeSchedule(empty, { 10: [[0, 0, 3]], 20: [[0, 0, 0]], 30: [[0, 0, 3]], 70: [[0, 0, 0]] });
        expect(schedule.remainingAt([[0, 0]], 15)).toBe(0.5);
        expect(schedule.remainingAt([[0, 0]], 25)).toBeNull();
        expect(schedule.remainingAt([[0, 0]], 30)).toBe(1);
        expect(schedule.remainingAt([[0, 0]], 60)).toBe(0.25);
    });

    it('does not jump up when the longer-lived part of a cloud leaves a younger part behind', () => {
        // Tile 0: gas 0..100. Tile 1 joins at 80 and outlives nothing: 80..95.
        const schedule = buildSmokeSchedule([[3, 0, 0]], { 80: [[1, 0, 3]], 95: [[1, 0, 0]], 100: [[0, 0, 0]] });
        const whole = schedule.remainingAt([[0, 0], [1, 0]], 90)!;
        expect(schedule.remainingAt([[1, 0]], 90)!).toBeLessThanOrEqual(whole);
    });
});

/** Gauge graphics are the ones drawn at DEPTH.smoke + 0.3. */
function fakeScene() {
    const objects: { depth: number; clears: number; lines: number; alpha: number }[] = [];
    const scene = {
        add: {
            graphics: () => {
                const state = { depth: 0, clears: 0, lines: 0, alpha: 1 };
                objects.push(state);
                const gfx: Record<string, unknown> = new Proxy({}, {
                    get: (_, name) => (value: number) => {
                        if (name === 'setDepth') state.depth = value;
                        if (name === 'setAlpha') state.alpha = value;
                        if (name === 'clear') { state.clears++; state.lines = 0; }
                        if (name === 'lineTo') state.lines++;
                        return gfx;
                    },
                });
                return gfx;
            },
            blitter: () => ({ setDepth() { return this; }, clear() {}, destroy() {}, create: () => ({ alpha: 1 }) }),
        },
        textures: { createCanvas: () => null, remove() {} },
    };
    const gauges = () => objects.filter((o) => o.depth === 2.3);
    return {
        scene,
        gauges,
        bodies: () => objects.filter((o) => o.depth === 2 || o.depth === 2.2),
        /** 0 lines = hidden; otherwise the two full rings plus the filled arc. */
        arc: () => gauges()[0]!.lines - 80,
        clears: () => gauges().reduce((sum, o) => sum + o.clears, 0),
    };
}

describe('smoke gauge drawing', () => {
    const timeline: MapTimeline = { 100: [[1, 1, 3]], 700: [[1, 1, 0]] };
    const map: MapView = { cols: 3, rows: 3, tiles: [[0, 0, 0], [0, 3, 0], [0, 0, 0]] };
    const onScreen = { minX: 0, minY: 0, maxX: 3 * TILE_SIZE, maxY: 3 * TILE_SIZE };
    const offScreen = { minX: 5000, minY: 5000, maxX: 6000, maxY: 6000 };

    function loaded() {
        const fake = fakeScene();
        const layer = new MapLayer(fake.scene as never, 0);
        layer.load(map);
        layer.setSmokeSchedule(buildSmokeSchedule([[0, 0, 0], [0, 0, 0], [0, 0, 0]], timeline));
        return { ...fake, layer };
    }

    it('follows the snapshot tick, also backwards, and redraws once per percent', () => {
        const { layer, arc, clears } = loaded();
        layer.setTick(400);
        expect(arc()).toBe(20);
        const drawn = clears();
        for (let i = 0; i < 30; i++) { layer.setTick(400); layer.update(i, onScreen); }
        layer.setTick(401);
        expect(clears()).toBe(drawn);
        layer.setTick(640);
        expect(arc()).toBe(4);
        layer.setTick(160);
        expect(arc()).toBe(36);
        let redraws = -clears();
        for (let tick = 160; tick < 700; tick += 2) layer.setTick(tick);
        redraws += clears();
        expect(redraws).toBeLessThanOrEqual(90);
    });

    it('defers redraws while off screen and catches up when the region comes back', () => {
        const { layer, arc, clears } = loaded();
        layer.setTick(400);
        layer.update(0, offScreen);
        const drawn = clears();
        layer.setTick(640);
        expect(clears()).toBe(drawn);
        layer.update(1, onScreen);
        expect(arc()).toBe(4);
    });

    it('never fades the body', () => {
        const { layer, bodies } = loaded();
        layer.setTick(699);
        expect(bodies().map((body) => body.alpha)).toEqual([1, 1]);
    });

    it('lets a snapshot value override the schedule until the clock goes back', () => {
        const { layer, arc } = loaded();
        layer.setTick(400);
        layer.setRegionRemainingAt(1, 1, 0.75);
        layer.setTick(500);
        expect(arc()).toBe(30);
        layer.setTick(400);
        expect(arc()).toBe(20);
    });
});
