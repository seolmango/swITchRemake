import type Phaser from 'phaser';
import type { RegionInfo, Theme } from '../types.ts';
import { SMOKE, TILE_SIZE } from '../constants.ts';
import { Palette } from '../palette.ts';
import { fillRoundedTiles, traceOrthogonalRoundedLoop, traceRegionOutlines } from './regionOutline.ts';
import { DEPTH } from './depth.ts';
import type { SmokeSchedule } from './smokeSchedule.ts';

/** Camera worldView (+ cull margin), in world px. */
export interface ViewBounds {
    minX: number;
    minY: number;
    maxX: number;
    maxY: number;
}

const GAUGE_SEGMENTS = 40;

type Point = readonly [number, number];
type AlphaAt = (x: number, y: number) => number;

interface SmokeRegion {
    readonly info: RegionInfo;
    /** Identity of the tile set. Same key → same shape, so the game objects are kept across tile changes. */
    readonly tileKey: string;
    /** A value a snapshot's `regions` carried. Wins over the schedule until the clock goes back. */
    reported: number | null;
    /** Gauge fill 0..1; null = no gauge. The smoke body itself never fades: it conceals until it is gone. */
    remaining: number | null;
    /** What the gauge graphics currently show, in whole percent. */
    drawn: number | null;
    readonly loops: Point[][];
    /** "x,y" of every tile, for the fill's corner rounding. */
    readonly tiles: ReadonlySet<string>;
    /** Where the gauge sits, world px. */
    readonly anchor: Point;
    readonly bounds: ViewBounds;
    /** The non-opaque tiles the fill was last drawn with; null = never drawn. */
    alphaKey: string | null;
    inView: boolean;
    readonly fill: Phaser.GameObjects.Graphics;
    readonly line: Phaser.GameObjects.Graphics;
    readonly gauge: Phaser.GameObjects.Graphics;
    dots: { bob: Phaser.GameObjects.Bob; x: number; y: number }[];
}

/** Buckets tiles by their (already quantised) alpha, so one fill style covers each bucket. */
export const groupByAlpha = (tiles: readonly Point[], alphaAt: AlphaAt): Map<number, Point[]> => {
    const groups = new Map<number, Point[]>();
    for (const tile of tiles) {
        const alpha = alphaAt(tile[0], tile[1]);
        const bucket = groups.get(alpha);
        if (bucket) bucket.push(tile);
        else groups.set(alpha, [tile]);
    }
    return groups;
};

const outlineLoopsFor = (tiles: readonly Point[]): Point[][] =>
    traceRegionOutlines(tiles).map((loop) => loop.map(([x, y]) => [x * TILE_SIZE, y * TILE_SIZE] as const));

/** The gas tile nearest the centroid. A diagonal or ring-shaped cloud has its centroid outside itself,
 * where a ring reads as belonging to whatever is there. */
const gaugeAnchor = ({ tiles, centerX, centerY }: RegionInfo): Point => tiles
    .map(([x, y]) => [(x + 0.5) * TILE_SIZE, (y + 0.5) * TILE_SIZE] as const)
    .reduce((best, tile) => (Math.hypot(tile[0] - centerX, tile[1] - centerY)
        < Math.hypot(best[0] - centerX, best[1] - centerY) ? tile : best));

/**
 * Smoke (gas) rendering.
 *
 * Phaser re-tessellates a Graphics command buffer on **every rendered frame**, not just when it is
 * re-emitted, so throttling redraws saves nothing. One `fillCircle` per dot (16 per tile, ~100 points
 * each, then earcut) cost 20ms+ per frame once the timeline turned a wide area into gas. The dot
 * pattern is therefore baked into one tile-sized texture and drawn as Blitter bobs (one quad per tile),
 * and the vector parts (merged silhouette, gauge) are only re-emitted when their inputs change.
 *
 * The lifetime only shows on the gauge ring, re-emitted when its whole percentage changes.
 */
export class SmokeLayer {
    private readonly scene: Phaser.Scene;
    private theme: Theme;
    private dotScale = 1;
    private regions = new Map<string, SmokeRegion>();
    private dots: Phaser.GameObjects.Blitter | null = null;
    private textureKey: string | null = null;
    private schedule: SmokeSchedule | null = null;
    /** Latest snapshot tick — the same clock the tile changes arrive on. */
    private tick: number | null = null;

    constructor(scene: Phaser.Scene, theme: Theme) {
        this.scene = scene;
        this.theme = theme;
    }

    /** Reconciles with a new set of gas regions. Untouched clusters keep their objects. */
    setRegions(infos: readonly RegionInfo[], alphaAt: AlphaAt): void {
        const next = new Map<string, SmokeRegion>();
        let changed = false;
        for (const info of infos) {
            const tileKey = info.tiles.map(([x, y]) => `${x},${y}`).sort().join(';');
            const prev = this.regions.get(info.id);
            if (prev && prev.tileKey === tileKey) {
                next.set(info.id, prev);
                continue;
            }
            changed = true;
            const region = this.createRegion(info, tileKey, prev?.reported ?? null);
            next.set(info.id, region);
        }
        for (const [id, region] of this.regions) {
            if (next.get(id) !== region) {
                changed = true;
                this.destroyRegion(region);
            }
        }
        this.regions = next;
        if (changed) this.rebuildDots(alphaAt);
        for (const region of next.values()) {
            if (region.alphaKey !== null) continue;
            this.drawFill(region, alphaAt);
            this.drawLine(region);
            this.updateGauge(region);
        }
    }

    getRegions(): RegionInfo[] {
        return Array.from(this.regions.values(), (r) => ({ ...r.info, remaining: r.remaining }));
    }

    /** An explicit value for one region (a snapshot's `regions`). Takes precedence over the schedule. */
    setRemaining(id: string, remaining: number): void {
        const region = this.regions.get(id);
        if (!region) return;
        region.reported = Math.max(0, Math.min(1, remaining));
        this.updateGauge(region);
    }

    setSchedule(schedule: SmokeSchedule | null): void {
        this.schedule = schedule;
        this.resetGauges();
    }

    /** Going back in time (replay seek, a new match) invalidates reported values. */
    setTick(tick: number): void {
        if (tick === this.tick) return;
        const rewound = this.tick !== null && tick < this.tick;
        this.tick = tick;
        if (rewound) this.resetGauges();
        else for (const region of this.regions.values()) this.updateGauge(region);
    }

    private resetGauges(): void {
        for (const region of this.regions.values()) {
            region.reported = null;
            this.updateGauge(region);
        }
    }

    /** Re-emits the ring only when what it shows changes, and only while on screen. */
    private updateGauge(region: SmokeRegion): void {
        region.remaining = region.reported
            ?? (this.tick === null ? null : this.schedule?.remainingAt(region.info.tiles, this.tick) ?? null);
        const step = region.remaining === null ? null : Math.ceil(region.remaining * 100);
        if (region.inView && step !== region.drawn) this.drawGauge(region);
    }

    /** Per-tile alphas changed: re-emit only the regions whose own tiles changed. */
    refreshAlphas(alphaAt: AlphaAt): void {
        for (const region of this.regions.values()) {
            if (this.alphaKeyOf(region, alphaAt) === region.alphaKey) continue;
            this.drawFill(region, alphaAt);
            this.applyDotAlpha(region, alphaAt);
        }
    }

    /** Theme, palette or dot density changed: colours are baked, so everything is redrawn. */
    restyle(theme: Theme, dotScale: number, alphaAt: AlphaAt): void {
        this.theme = theme;
        this.dotScale = dotScale;
        this.rebuildDots(alphaAt);
        for (const region of this.regions.values()) {
            this.drawFill(region, alphaAt);
            this.drawLine(region);
            this.drawGauge(region);
        }
    }

    /** Per frame: only toggles visibility of off-screen regions. */
    cull(view: ViewBounds): void {
        for (const region of this.regions.values()) {
            const b = region.bounds;
            const inView = b.maxX >= view.minX && b.minX <= view.maxX && b.maxY >= view.minY && b.minY <= view.maxY;
            if (inView === region.inView) continue;
            region.inView = inView;
            this.applyVisibility(region);
            if (inView) this.updateGauge(region);
        }
    }

    destroy(): void {
        for (const region of this.regions.values()) this.destroyRegion(region);
        this.regions.clear();
        this.destroyDots();
    }

    private createRegion(info: RegionInfo, tileKey: string, reported: number | null): SmokeRegion {
        const xs = info.tiles.map(([x]) => x), ys = info.tiles.map(([, y]) => y);
        const add = (depth: number) => this.scene.add.graphics().setDepth(depth);
        const region: SmokeRegion = {
            info,
            tileKey,
            reported,
            remaining: null,
            drawn: null,
            loops: outlineLoopsFor(info.tiles),
            tiles: new Set(info.tiles.map(([x, y]) => `${x},${y}`)),
            anchor: gaugeAnchor(info),
            bounds: {
                minX: Math.min(...xs) * TILE_SIZE, minY: Math.min(...ys) * TILE_SIZE,
                maxX: (Math.max(...xs) + 1) * TILE_SIZE, maxY: (Math.max(...ys) + 1) * TILE_SIZE,
            },
            alphaKey: null,
            inView: true,
            fill: add(DEPTH.smoke),
            line: add(DEPTH.smoke + 0.2),
            gauge: add(DEPTH.smoke + 0.3),
            dots: [],
        };
        this.applyVisibility(region);
        return region;
    }

    private destroyRegion(region: SmokeRegion): void {
        region.fill.destroy();
        region.line.destroy();
        region.gauge.destroy();
    }

    private applyVisibility(region: SmokeRegion): void {
        region.fill.setVisible(region.inView);
        region.line.setVisible(region.inView);
        region.gauge.setVisible(region.inView);
    }

    private alphaKeyOf(region: SmokeRegion, alphaAt: AlphaAt): string {
        let key = '';
        region.info.tiles.forEach(([x, y], i) => {
            const alpha = alphaAt(x, y);
            if (alpha !== 1) key += `${i}:${alpha};`;
        });
        return key;
    }

    /** One piece per tile at that tile's alpha. Corners round by the whole cloud's silhouette, so the
     * viewer's see-through pocket meets the rest of the cloud without gaps. */
    private drawFill(region: SmokeRegion, alphaAt: AlphaAt): void {
        region.alphaKey = this.alphaKeyOf(region, alphaAt);
        const g = region.fill;
        g.clear();
        const dark = this.theme === 1;
        const has = (x: number, y: number): boolean => region.tiles.has(`${x},${y}`);
        const fill = (tiles: readonly Point[]) =>
            fillRoundedTiles(g, tiles, has, TILE_SIZE, SMOKE.blobCornerRadius);
        for (const [tileAlpha, tiles] of groupByAlpha(region.info.tiles, alphaAt)) {
            if (tileAlpha <= 0) continue;
            g.fillStyle(dark ? Palette.black : Palette.smoke[0], dark ? 0.85 * tileAlpha : tileAlpha);
            fill(tiles);
            if (dark) {
                g.fillStyle(Palette.smoke[1], 0.13 * tileAlpha);
                fill(tiles);
            }
        }
    }

    /** Silhouette once per region, not per alpha group — stroking each group would ring the viewer's
     * see-through pocket with its own outline. */
    private drawLine(region: SmokeRegion): void {
        const g = region.line;
        const color = this.theme === 1 ? Palette.smoke[1] : Palette.smoke[2];
        g.clear();
        // Path points capture the line width when they are traced, so the style goes first.
        g.lineStyle(SMOKE.strokeWidth, color, 0);
        g.beginPath();
        for (const loop of region.loops) traceOrthogonalRoundedLoop(g, loop, SMOKE.blobCornerRadius);
        // Phaser's WebGL Graphics renderer can silently drop the first stroke issued after clear().
        // Burn that cycle with an invisible stroke of the same geometry.
        g.strokePath();
        g.lineStyle(SMOKE.strokeWidth, color, 0.8);
        g.strokePath();
    }

    /** Polylines rather than `arc`: it is tessellated every frame, and a ring this small needs few points. */
    private drawGauge(region: SmokeRegion): void {
        const g = region.gauge;
        const color = this.theme === 1 ? Palette.smoke[1] : Palette.smoke[2];
        const [centerX, centerY] = region.anchor;
        region.drawn = region.remaining === null ? null : Math.ceil(region.remaining * 100);
        g.clear();
        if (region.drawn === null) return;
        const stroke = (fraction: number, alpha: number): void => {
            const segments = Math.ceil(GAUGE_SEGMENTS * fraction);
            g.lineStyle(SMOKE.gaugeWidth, color, alpha);
            g.beginPath();
            g.moveTo(centerX, centerY - SMOKE.gaugeRadius);
            for (let i = 1; i <= segments; i++) {
                const a = -Math.PI / 2 + (i / segments) * fraction * Math.PI * 2;
                g.lineTo(centerX + Math.cos(a) * SMOKE.gaugeRadius, centerY + Math.sin(a) * SMOKE.gaugeRadius);
            }
            g.strokePath();
        };
        // Same first-stroke workaround as drawLine.
        stroke(1, 0);
        stroke(1, 0.3);
        if (region.drawn > 0) stroke(region.drawn / 100, 1);
    }

    private applyDotAlpha(region: SmokeRegion, alphaAt: AlphaAt): void {
        const base = this.theme === 1 ? 0.5 : 0.35;
        for (const dot of region.dots) dot.bob.alpha = base * alphaAt(dot.x, dot.y);
    }

    private rebuildDots(alphaAt: AlphaAt): void {
        const spacing = SMOKE.dotSpacing * this.dotScale;
        const color = this.theme === 1 ? Palette.smoke[1] : Palette.smoke[2];
        const key = spacing > 0 && this.regions.size > 0 ? `smoke-dots:${color}:${spacing}` : null;
        if (key !== this.textureKey) {
            this.destroyDots();
            if (key !== null) {
                this.bakeDots(key, color, spacing);
                this.textureKey = key;
                this.dots = this.scene.add.blitter(0, 0, key).setDepth(DEPTH.smoke + 0.1);
            }
        }
        this.dots?.clear();
        for (const region of this.regions.values()) {
            region.dots = this.dots
                ? region.info.tiles.map(([x, y]) => ({ bob: this.dots!.create(x * TILE_SIZE, y * TILE_SIZE), x, y }))
                : [];
            this.applyDotAlpha(region, alphaAt);
        }
    }

    /** One tile's worth of dots. A canvas-backed texture survives WebGL context loss: Phaser re-uploads it. */
    private bakeDots(key: string, color: number, spacing: number): void {
        const texture = this.scene.textures.createCanvas(key, TILE_SIZE, TILE_SIZE);
        if (!texture) return;
        const context = texture.getContext();
        context.fillStyle = `#${color.toString(16).padStart(6, '0')}`;
        for (let y = spacing / 2; y < TILE_SIZE; y += spacing) {
            for (let x = spacing / 2; x < TILE_SIZE; x += spacing) {
                context.beginPath();
                context.arc(x, y, SMOKE.dotRadius, 0, Math.PI * 2);
                context.fill();
            }
        }
        texture.refresh();
    }

    private destroyDots(): void {
        this.dots?.destroy();
        this.dots = null;
        if (this.textureKey !== null) this.scene.textures.remove(this.textureKey);
        this.textureKey = null;
    }
}
