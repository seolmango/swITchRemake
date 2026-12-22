import { describe, expect, it } from 'vitest';
import { TilePhysics, type MapView } from '../types.ts';
import { MOTION_PRESETS, QUALITY_PRESETS, TILE_SIZE } from '../constants.ts';
import { MapLayer } from './MapLayer.ts';

/** Records how often each object is re-emitted (`clear`) — the thing the renderer must avoid doing. */
function fakeScene() {
    const graphics: { clears: number; alpha: number; visible: boolean; destroyed: boolean; depth: number }[] = [];
    const bobs: { x: number; y: number; alpha: number }[] = [];
    const textures = new Set<string>();
    const scene = {
        add: {
            graphics: () => {
                const state = { clears: 0, alpha: 1, visible: true, destroyed: false, depth: 0 };
                graphics.push(state);
                const gfx: Record<string, unknown> = new Proxy({}, {
                    get: (_, name) => (value: unknown) => {
                        if (name === 'clear') state.clears++;
                        if (name === 'setAlpha') state.alpha = value as number;
                        if (name === 'setVisible') state.visible = value as boolean;
                        if (name === 'setDepth') state.depth = value as number;
                        if (name === 'destroy') state.destroyed = true;
                        return gfx;
                    },
                });
                return gfx;
            },
            blitter: () => {
                const blitter = {
                    setDepth: () => blitter,
                    clear: () => { bobs.length = 0; },
                    destroy: () => { bobs.length = 0; },
                    create: (x: number, y: number) => {
                        const bob = { x, y, alpha: 1 };
                        bobs.push(bob);
                        return bob;
                    },
                };
                return blitter;
            },
        },
        textures: {
            createCanvas: (key: string) => {
                textures.add(key);
                return { getContext: () => ({ beginPath() {}, arc() {}, fill() {} }), refresh() {} };
            },
            remove: (key: string) => { textures.delete(key); },
        },
    };
    return {
        scene,
        bobs,
        textures,
        live: () => graphics.filter((g) => !g.destroyed),
        clears: () => graphics.reduce((sum, g) => sum + g.clears, 0),
    };
}

/** Two separate gas clusters and one bush tile. */
function testMap(): MapView {
    const tiles = Array.from({ length: 8 }, () => Array<TilePhysics>(8).fill(TilePhysics.Floor));
    tiles[1]![1] = tiles[1]![2] = TilePhysics.Gas;
    tiles[5]![5] = TilePhysics.Gas;
    tiles[3]![3] = TilePhysics.Bush;
    return { cols: 8, rows: 8, tiles };
}

const view = { minX: 0, minY: 0, maxX: 8 * TILE_SIZE, maxY: 8 * TILE_SIZE };

function loaded() {
    const fake = fakeScene();
    const layer = new MapLayer(fake.scene as never, 0);
    layer.load(testMap());
    layer.update(0, view);
    return { ...fake, layer };
}

describe('map layer concealment redraws', () => {
    it('re-emits no geometry while nothing changes', () => {
        const { layer, clears } = loaded();
        // The storm layers are hidden without a rect but still cleared each frame.
        const perFrame = 2;
        layer.setRegionRemainingAt(1, 1, 1);
        const before = clears();
        for (let frame = 0; frame < 30; frame++) {
            layer.update(frame, view);
            layer.setTileAlphas([]);
            layer.setRegionRemainingAt(1, 1, 1);
            layer.load(testMap());
        }
        expect(clears() - before).toBe(30 * perFrame);
    });

    it('keeps one dot quad per gas tile and a single texture', () => {
        const { bobs, textures } = loaded();
        expect(bobs).toHaveLength(3);
        expect(textures.size).toBe(1);
    });

    it('rebuilds only the region a tile change touches', () => {
        const { layer, live, bobs } = loaded();
        const before = live();
        layer.setTile(6, 5, TilePhysics.Gas);
        const after = live();
        // fill, outline and gauge of the grown cluster are replaced; the other cluster keeps its objects.
        expect(before.filter((g) => !after.includes(g))).toHaveLength(3);
        expect(after).toHaveLength(before.length);
        expect(bobs).toHaveLength(4);
    });

    it('leaves smoke alone when only a wall changes', () => {
        const { layer, live, clears } = loaded();
        const before = live();
        const count = clears();
        layer.setTile(0, 0, TilePhysics.Wall);
        expect(live()).toEqual(before);
        expect(clears() - count).toBe(1);
    });

    it('applies tile alphas to the dots of the affected tiles only', () => {
        const { layer, bobs } = loaded();
        layer.setTileAlphas([{ x: 5, y: 5, alpha: 0.5 }]);
        layer.update(1, view);
        const alphaAt = (tx: number) => bobs.find((bob) => bob.x === tx * TILE_SIZE)!.alpha;
        expect(alphaAt(5)).toBeCloseTo(0.35 * 0.5);
        expect(alphaAt(1)).toBeCloseTo(0.35);
    });

    it('keeps the body opaque and only re-emits the gauge when its percentage changes', () => {
        const { layer, clears, bobs, live } = loaded();
        const before = clears();
        layer.setRegionRemainingAt(5, 5, 0.5);
        layer.setRegionRemainingAt(5, 5, 0.499);
        expect(clears() - before).toBe(1);
        expect(bobs.every((bob) => Math.abs(bob.alpha - 0.35) < 1e-9)).toBe(true);
        expect(live().every((g) => g.alpha === 1)).toBe(true);
    });

    it('drops the dot texture at low quality and on destroy', () => {
        const { layer, textures, bobs } = loaded();
        const options = { motion: MOTION_PRESETS.standard, reduceFlash: false, display: { showNumber: true, showNickname: false } };
        layer.setRenderOptions({ ...options, quality: QUALITY_PRESETS.low });
        expect(textures.size).toBe(0);
        expect(bobs).toHaveLength(0);
        layer.setRenderOptions({ ...options, quality: QUALITY_PRESETS.high });
        expect(textures.size).toBe(1);
        layer.destroy();
        expect(textures.size).toBe(0);
    });
});
