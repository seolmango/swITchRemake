import type Phaser from 'phaser';
import { TilePhysics, type FloorVariant, type MapView, type RegionInfo, type StormRect, type Theme } from '../types.ts';
import { CONCEAL, FLOOR, GRASS, MOTION_PRESETS, QUALITY_PRESETS, SCALE, STORM, TILE_SIZE, WALL, WORLD_MARGIN_TILES, type RenderOptions } from '../constants.ts';
import { Palette } from '../palette.ts';
import { traceQuadraticCurve } from './shapes.ts';
import { buildRegions, collectTiles } from './regions.ts';
import { fillRoundedTiles, traceOrthogonalRoundedLoop, traceRegionOutlines } from './regionOutline.ts';
import { DEPTH } from './depth.ts';
import { groupByAlpha, SmokeLayer, type ViewBounds } from './SmokeLayer.ts';
import type { SmokeSchedule } from './smokeSchedule.ts';

export type { ViewBounds };

const rectsIntersect = (ax: number, ay: number, aRight: number, aBottom: number, v: ViewBounds): boolean =>
    aRight >= v.minX && ax <= v.maxX && aBottom >= v.minY && ay <= v.maxY;

/** Merged outer boundary of a tile set, in world px. Adjacent tiles share no edge, so a solid patch
 * strokes as one silhouette instead of a grid of individually-outlined squares. */
const outlineLoopsFor = (tiles: readonly (readonly [number, number])[]): (readonly [number, number])[][] =>
    traceRegionOutlines(tiles).map((loop) => loop.map(([x, y]) => [x * TILE_SIZE, y * TILE_SIZE] as const));

/** Clips rect (x,y,w,h) to `view`, or returns null if there's no overlap. */
function intersectRect(x: number, y: number, w: number, h: number, view: ViewBounds): [number, number, number, number] | null {
    const x0 = Math.max(x, view.minX), y0 = Math.max(y, view.minY);
    const x1 = Math.min(x + w, view.maxX), y1 = Math.min(y + h, view.maxY);
    if (x1 <= x0 || y1 <= y0) return null;
    return [x0, y0, x1 - x0, y1 - y0];
}

export class MapLayer {
    private map: MapView | null = null;
    private bushTiles: [number, number][] = [];
    private bushSet = new Set<string>();
    /** "x,y" of every gas tile → its region id. Lets the wire format address a region by any one of its
     * tiles instead of shipping a string id the server would have to derive the same way. */
    private tileToRegionId = new Map<string, string>();
    private theme: Theme;
    private floorVariant: FloorVariant = 'default';
    private stormRect: StormRect | null = null;
    /** Per-tile opacity overrides for concealment tiles, keyed "x,y". Absent = fully opaque. The caller
     * (server) owns this entirely — the renderer never derives it from anyone's position. See `setTileAlphas`. */
    private tileAlphas = new Map<string, number>();
    /** Set when `tileAlphas` actually changed; consumed by the next `update`. */
    private concealDirty = false;
    /** Grass is re-emitted only when its inputs change; this covers everything except the culled tile range. */
    private grassDirty = true;
    private grassRange = '';

    /** 유저 설정에서 내려온 렌더 옵션. 매 프레임 읽히므로 참조만 갈아끼운다. */
    private options: RenderOptions = {
        motion: MOTION_PRESETS.standard,
        quality: QUALITY_PRESETS.high,
        reduceFlash: false,
        display: { showNumber: true, showNickname: false },
    };

    private readonly staticGfx: Phaser.GameObjects.Graphics;
    private readonly stormFillGfx: Phaser.GameObjects.Graphics;
    private readonly stormBorderGfx: Phaser.GameObjects.Graphics;
    private readonly grassGfx: Phaser.GameObjects.Graphics;
    private readonly smoke: SmokeLayer;

    constructor(scene: Phaser.Scene, theme: Theme) {
        this.theme = theme;
        this.staticGfx = scene.add.graphics().setDepth(DEPTH.mapStatic);
        this.stormFillGfx = scene.add.graphics().setDepth(DEPTH.stormFill);
        this.stormBorderGfx = scene.add.graphics().setDepth(DEPTH.stormBorder);
        this.grassGfx = scene.add.graphics().setDepth(DEPTH.grass);
        this.smoke = new SmokeLayer(scene, theme);
    }

    get worldWidth(): number {
        return (this.map?.cols ?? 0) * TILE_SIZE;
    }

    get worldHeight(): number {
        return (this.map?.rows ?? 0) * TILE_SIZE;
    }

    get worldMarginPx(): number {
        return WORLD_MARGIN_TILES * TILE_SIZE;
    }

    /**
     * Loads a map. When the dimensions match the current one (tile changes, replay keyframes) only the
     * layers whose tiles actually differ are rebuilt.
     */
    load(map: MapView): void {
        const prev = this.map;
        const next: MapView = { ...map, tiles: map.tiles.map((row) => row.slice()) };
        this.map = next;

        const changed = new Set<TilePhysics>();
        const resized = !prev || prev.cols !== next.cols || prev.rows !== next.rows;
        if (!resized) {
            for (let y = 0; y < next.rows; y++) {
                for (let x = 0; x < next.cols; x++) {
                    const before = prev.tiles[y]?.[x], after = next.tiles[y]?.[x];
                    if (before === after) continue;
                    if (before !== undefined) changed.add(before);
                    if (after !== undefined) changed.add(after);
                }
            }
        }

        if (resized || changed.has(TilePhysics.Bush)) {
            this.bushTiles = collectTiles(next, TilePhysics.Bush);
            this.bushSet = new Set(this.bushTiles.map(([x, y]) => `${x},${y}`));
            this.grassDirty = true;
        }
        if (resized || changed.has(TilePhysics.Gas)) {
            const regions = buildRegions(next, TilePhysics.Gas);
            this.tileToRegionId = new Map();
            for (const region of regions) {
                for (const [cx, cy] of region.tiles) this.tileToRegionId.set(`${cx},${cy}`, region.id);
            }
            this.smoke.setRegions(regions, this.alphaAt);
        }
        // The static layer is floor, grid and walls only.
        if (resized || changed.has(TilePhysics.Wall)) this.redrawStatic();
    }

    /** Applies one tile change (e.g. the storm destroying a single wall/gas tile). Convenience wrapper over `setTiles`. */
    setTile(x: number, y: number, physics: TilePhysics): void {
        this.setTiles([{ x, y, physics }]);
    }

    /**
     * Applies a batch of tile changes as one rebuild. Real timelines can move dozens of tiles in a
     * single tick near the shrinking boundary (BattleField's tick 2048 touches 62 at once).
     */
    setTiles(changes: readonly { x: number; y: number; physics: TilePhysics }[]): void {
        if (!this.map || changes.length === 0) return;
        const newTiles = this.map.tiles.map((row) => row.slice());
        for (const { x, y, physics } of changes) {
            const row = newTiles[y];
            if (row) row[x] = physics;
        }
        this.load({ ...this.map, tiles: newTiles });
    }

    setTheme(theme: Theme): void {
        this.theme = theme;
        this.redrawStatic();
        this.restyleConcealment();
    }

    /** 품질/모션/섬광 설정 반영. 수풀과 연막은 품질이 바뀐 때만 다시 만든다. */
    setRenderOptions(options: RenderOptions): void {
        const qualityChanged = options.quality !== this.options.quality;
        this.options = options;
        if (qualityChanged) this.restyleConcealment();
    }

    /** 색각 보조 모드가 바뀌어 팔레트 값 자체가 달라졌을 때. 한 번 구워둔 레이어를 다시 그린다. */
    refreshColors(): void {
        this.redrawStatic();
        this.restyleConcealment();
    }

    private restyleConcealment(): void {
        this.grassDirty = true;
        this.smoke.restyle(this.theme, this.options.quality.smokeDotScale, this.alphaAt);
    }

    setFloorVariant(variant: FloorVariant): void {
        this.floorVariant = variant;
        this.redrawStatic();
    }

    setStormRect(rect: StormRect | null): void {
        this.stormRect = rect;
    }

    /**
     * Replaces the whole per-tile opacity override set for concealment (bush/gas) tiles. Any tile NOT in
     * `overrides` renders fully opaque, so the caller only ever sends the exceptions — in the legacy vision
     * model that's just the handful of tiles near the viewer (measured worst case: 13 tiles on BattleField),
     * which is why full replacement every tick is affordable and no delta protocol is needed.
     *
     * Replacement (not merge) semantics deliberately: a tile dropping out of the set must go back to opaque
     * on its own, otherwise stale see-through patches would trail behind a moving viewer forever.
     *
     * The renderer batches one draw per distinct alpha value, so values are quantised on ingest to bound
     * that batch count no matter what the caller sends.
     */
    setTileAlphas(overrides: readonly { x: number; y: number; alpha: number }[]): void {
        const next = new Map<string, number>();
        for (const { x, y, alpha } of overrides) {
            const clamped = Math.max(0, Math.min(1, alpha));
            next.set(`${x},${y}`, Math.round(clamped * CONCEAL.alphaQuantSteps) / CONCEAL.alphaQuantSteps);
        }
        // Callers are expected to resend the same set every tick while nothing moves, so compare before
        // marking dirty — otherwise the throttle bypass above would fire every single frame.
        const prev = this.tileAlphas;
        let changed = prev.size !== next.size;
        if (!changed) {
            for (const [key, alpha] of next) {
                if (prev.get(key) !== alpha) { changed = true; break; }
            }
        }
        this.tileAlphas = next;
        if (changed) this.concealDirty = true;
    }

    private readonly alphaAt = (x: number, y: number): number => this.tileAlphas.get(`${x},${y}`) ?? 1;

    getRegions(): RegionInfo[] {
        return this.smoke.getRegions();
    }

    /** When each tile is gas, from the map bundle's timeline. null hides the lifetime gauges. */
    setSmokeSchedule(schedule: SmokeSchedule | null): void {
        this.smoke.setSchedule(schedule);
    }

    /** The snapshot clock the lifetime gauges are read at. */
    setTick(tick: number): void {
        this.smoke.setTick(tick);
    }

    /** 0..1 — how much of a gas region's lifetime is left. Only drives the gauge ring. */
    setRegionRemaining(id: string, remaining: number): void {
        this.smoke.setRemaining(id, remaining);
    }

    /** Same, addressed by any tile belonging to the region — the form the wire protocol uses. */
    setRegionRemainingAt(x: number, y: number, remaining: number): void {
        const id = this.tileToRegionId.get(`${x},${y}`);
        if (id) this.setRegionRemaining(id, remaining);
    }

    /**
     * Per-frame work. Grass and smoke are only re-emitted when something they depend on changed (tiles,
     * tile alphas, theme, palette, quality, culled tile range) — see `SmokeLayer` for why that alone is
     * not enough for smoke. The storm fill and border track a rect that moves every frame, so both are
     * redrawn every frame; a stale cadence made the fill visibly lag behind the border.
     */
    update(t: number, view: ViewBounds): void {
        if (this.concealDirty) {
            this.concealDirty = false;
            this.grassDirty = true;
            this.smoke.refreshAlphas(this.alphaAt);
        }
        // Exactly the inputs of the grass view cull: it only changes when the view crosses a tile edge.
        const range = `${Math.ceil(view.minX / TILE_SIZE)},${Math.ceil(view.minY / TILE_SIZE)},${Math.floor(view.maxX / TILE_SIZE)},${Math.floor(view.maxY / TILE_SIZE)}`;
        if (this.grassDirty || range !== this.grassRange) {
            this.grassDirty = false;
            this.grassRange = range;
            this.redrawGrass(view);
        }
        this.smoke.cull(view);
        this.redrawStormFill(t, view);
        this.redrawStormBorder(t);
    }

    destroy(): void {
        this.staticGfx.destroy();
        this.stormFillGfx.destroy();
        this.stormBorderGfx.destroy();
        this.grassGfx.destroy();
        this.smoke.destroy();
    }

    private redrawStatic(): void {
        const g = this.staticGfx;
        g.clear();
        const map = this.map;
        if (!map) return;
        const dark = this.theme === 1;
        const w = map.cols * TILE_SIZE, h = map.rows * TILE_SIZE;

        g.fillStyle(dark ? Palette.black : (this.floorVariant === 'light' ? 0xE4F1FF : Palette.blue[0]), 1);
        g.fillRect(0, 0, w, h);

        g.lineStyle(FLOOR.gridLineWidth, dark ? Palette.blue[2] : Palette.white, dark ? 0.22 : (this.floorVariant === 'light' ? 1 : 0.95));
        g.beginPath();
        for (let c = 1; c < map.cols; c++) {
            g.moveTo(c * TILE_SIZE, 0);
            g.lineTo(c * TILE_SIZE, h);
        }
        for (let r = 1; r < map.rows; r++) {
            g.moveTo(0, r * TILE_SIZE);
            g.lineTo(w, r * TILE_SIZE);
        }
        g.strokePath();

        for (let y = 0; y < map.rows; y++) {
            const row = map.tiles[y];
            if (!row) continue;
            for (let x = 0; x < map.cols; x++) {
                if (row[x] !== TilePhysics.Wall) continue;
                const tx = x * TILE_SIZE, ty = y * TILE_SIZE;
                if (!dark) {
                    g.fillStyle(Palette.gray[0], 1);
                    g.fillRect(tx, ty, TILE_SIZE, TILE_SIZE);
                    g.lineStyle(WALL.strokeWidth, Palette.gray[2], 1);
                    g.strokeRect(tx + 1, ty + 1, TILE_SIZE - 2, TILE_SIZE - 2);
                    g.lineStyle(WALL.strokeWidth, Palette.white, 0.9);
                } else {
                    g.lineStyle(WALL.strokeWidth, Palette.gray[2], 0.85);
                    g.strokeRect(tx + 1, ty + 1, TILE_SIZE - 2, TILE_SIZE - 2);
                    g.lineStyle(WALL.strokeWidth, Palette.gray[2], 0.4);
                }
                const off = (y % 2) ? TILE_SIZE / 2 : 0;
                g.beginPath();
                g.moveTo(tx + 2, ty + TILE_SIZE / 2);
                g.lineTo(tx + TILE_SIZE - 2, ty + TILE_SIZE / 2);
                g.moveTo(tx + off + TILE_SIZE / 4, ty + 2);
                g.lineTo(tx + off + TILE_SIZE / 4, ty + TILE_SIZE / 2);
                const thirdX = tx + ((off + TILE_SIZE / 4 + TILE_SIZE / 2) % TILE_SIZE);
                g.moveTo(thirdX, ty + TILE_SIZE / 2);
                g.lineTo(thirdX, ty + TILE_SIZE - 2);
                g.strokePath();
            }
        }
    }

    /**
     * Four bands (top/bottom/left/right) around the safe-zone rect, extended out to the map's margin
     * so the danger zone reads as a visible border from tick 0 instead of a hard cutoff at the map edge.
     * Solid fills abut seamlessly regardless of band boundaries; the dark-mode hatch pattern used to
     * visibly seam at those boundaries because each band restarted its own pattern grid from its own
     * corner — fixed by sampling `drawDiagonalHatch` from one shared world-space grid (see below) instead,
     * which also makes a uniform drift trivial. (Tried an actual GPU geometry-mask hole-punch first, per
     * the original request, but it crashed the WebGL renderer here — Framebuffer status: Incomplete
     * Attachment — so this achieves the same seamless look without touching the mask system.)
     */
    private redrawStormFill(t: number, view: ViewBounds): void {
        const g = this.stormFillGfx;
        g.clear();
        if (!this.map || !this.stormRect) {
            g.setVisible(false);
            return;
        }
        g.setVisible(true);

        const margin = this.worldMarginPx;
        const outerX = -margin, outerY = -margin;
        const outerW = this.worldWidth + margin * 2, outerH = this.worldHeight + margin * 2;
        const { x: zx, y: zy, width: zw, height: zh } = this.stormRect;
        const dark = this.theme === 1;
        const driftY = t * STORM.driftSpeedPerSec;

        const bands: [number, number, number, number][] = [
            [outerX, outerY, outerW, zy - outerY],
            [outerX, zy + zh, outerW, outerY + outerH - (zy + zh)],
            [outerX, zy, zx - outerX, zh],
            [zx + zw, zy, outerX + outerW - (zx + zw), zh],
        ];

        for (const [bx, by, bw, bh] of bands) {
            if (bw <= 0 || bh <= 0) continue;
            if (!dark) {
                g.fillStyle(Palette.red[0], 0.8);
                g.fillRect(bx, by, bw, bh);
                g.fillStyle(Palette.red[1], 0.45);
                g.fillRect(bx, by, bw, bh);
            } else {
                // The flat base fill is one cheap draw call regardless of size, so it always covers the
                // whole band. The hatch pattern below is the expensive part (many line segments), so its
                // grid generation is bounded to the camera's current view — on a large map with a huge
                // danger-zone band, generating the full pattern every frame regardless of what's on screen
                // was the single biggest per-frame cost in the engine.
                g.fillStyle(Palette.red[2], 0.1);
                g.fillRect(bx, by, bw, bh);
                const clip = this.options.quality.stormHatch ? intersectRect(bx, by, bw, bh, view) : null;
                if (clip) drawDiagonalHatch(g, clip[0], clip[1], clip[2], clip[3], driftY);
            }
        }
    }

    private redrawStormBorder(t: number): void {
        const g = this.stormBorderGfx;
        g.clear();
        if (!this.stormRect) return;
        const dark = this.theme === 1;
        // 섬광 줄이기: 맥동을 없애고 평균 밝기로 고정한다. 테두리 자체는 그대로라 정보 손실은 없다.
        const alpha = this.options.reduceFlash ? 0.85 : 0.75 + Math.sin(t * STORM.pulseSpeed) * 0.25;
        g.lineStyle(dark ? STORM.strokeWidthDark : STORM.strokeWidthLight, Palette.red[2], alpha);
        g.strokeRect(this.stormRect.x, this.stormRect.y, this.stormRect.width, this.stormRect.height);
    }

    /**
     * One piece per tile (see `fillRoundedTiles`), so enclosed holes stay open and a patch has no seams.
     * Corners round by the whole patch, not the alpha group, so the see-through pocket leaves no gaps.
     *
     * Each layer's own alpha is multiplied by the tile alpha rather than compositing the finished tile
     * once. Not identical to true group opacity, but monotonic and correct at both ends (at alpha 0 every
     * layer vanishes and the floor shows through), and it avoids needing one Graphics object per distinct
     * alpha just to call `setAlpha` on it.
     */
    private redrawGrass(view: ViewBounds): void {
        const g = this.grassGfx;
        g.clear();
        if (this.bushTiles.length === 0) return;
        const dark = this.theme === 1;

        // Culling to the view is safe even though tiles are merged below: the cull margin puts the
        // resulting cut edge well off-screen, so it never shows as a fake boundary.
        const visibleTiles = this.bushTiles.filter(([cx, cy]) => rectsIntersect(cx * TILE_SIZE, cy * TILE_SIZE, (cx + 1) * TILE_SIZE, (cy + 1) * TILE_SIZE, view));
        if (visibleTiles.length === 0) return;

        const inBush = (x: number, y: number): boolean => this.bushSet.has(`${x},${y}`);
        for (const [tileAlpha, tiles] of groupByAlpha(visibleTiles, this.alphaAt)) {
            if (tileAlpha <= 0) continue;

            const fill = () => fillRoundedTiles(g, tiles, inBush, TILE_SIZE, GRASS.blobCornerRadius);
            g.fillStyle(dark ? Palette.grass[2] : Palette.grass[0], (dark ? 0.16 : 1) * tileAlpha);
            fill();
            if (dark) {
                g.fillStyle(Palette.black, 0.55 * tileAlpha);
                fill();
            }

            const blades = this.options.quality.grassBlades;
            if (blades <= 0) continue;
            g.lineStyle(GRASS.lineWidth, Palette.grass[2], (dark ? 0.95 : 0.85) * tileAlpha);
            g.beginPath();
            for (const [cx, cy] of tiles) {
                const x = cx * TILE_SIZE, y = cy * TILE_SIZE;
                for (let i = 0; i < blades; i++) {
                    const bx = x + GRASS.bladeOffsetX + i * GRASS.bladeStepX + (i % 2 ? GRASS.bladeAltOffsetX : 0);
                    const by = y + TILE_SIZE - GRASS.bladeBottomOffset - (i % 3) * GRASS.bladeBottomStep;
                    traceQuadraticCurve(g, bx, by, bx, by - GRASS.bladeControlY, bx, by - GRASS.bladeHeight);
                }
            }
            g.strokePath();
        }

        // Silhouette last, and only once for the whole patch. Stroking per alpha group instead would ring
        // the see-through pocket with its own outline, reading as a hole cut into the bush rather than as
        // the grass simply thinning out where the viewer is standing.
        g.beginPath();
        for (const loop of outlineLoopsFor(visibleTiles)) traceOrthogonalRoundedLoop(g, loop, GRASS.blobCornerRadius);
        g.lineStyle(GRASS.blobStrokeWidth, dark ? Palette.grass[2] : Palette.grass[1], dark ? 0.7 : 0.9);
        g.strokePath();
    }
}

/**
 * Liang-Barsky line clip: returns the portion of segment (x0,y0)-(x1,y1) inside the [xmin,xmax]x[ymin,ymax]
 * rect, or null if none of it is. Needed because `drawDiagonalHatch`'s segments extend past whichever
 * grid cell "owns" them (up to ~25 demo-px = ~160 world px) — without clipping, hatch strokes bled past
 * a band's true edge into the safe zone, reading as the storm border lagging behind the visible danger
 * texture by about a tile ("한칸 뒤에 외곽선이 따라오는 느낌").
 */
/*
 * 한 프레임에 수천 번 불린다(격자 칸 × 칸마다 선분 3개). 그래서 호출마다 아무것도 새로 만들지
 * 않는다 — 경계 네 쌍과 결과 좌표를 모듈 수준 스크래치에 쓴다. 호출자가 다음 호출 전에 값을
 * 읽어 가므로(바로 moveTo/lineTo로 넘긴다) 공유해도 안전하고, 이 파일 밖으로 새지 않는다.
 * 판정 순서와 수식은 Liang-Barsky 원문 그대로다.
 */
const CLIP_P = [0, 0, 0, 0];
const CLIP_Q = [0, 0, 0, 0];
const CLIP_OUT = [0, 0, 0, 0];

function clipSegmentToRect(x0: number, y0: number, x1: number, y1: number, xmin: number, ymin: number, xmax: number, ymax: number): boolean {
    let t0 = 0, t1 = 1;
    const dx = x1 - x0, dy = y1 - y0;
    CLIP_P[0] = -dx; CLIP_Q[0] = x0 - xmin;
    CLIP_P[1] = dx;  CLIP_Q[1] = xmax - x0;
    CLIP_P[2] = -dy; CLIP_Q[2] = y0 - ymin;
    CLIP_P[3] = dy;  CLIP_Q[3] = ymax - y0;
    for (let i = 0; i < 4; i++) {
        const p = CLIP_P[i]!, q = CLIP_Q[i]!;
        if (p === 0) {
            if (q < 0) return false;
            continue;
        }
        const r = q / p;
        if (p < 0) {
            if (r > t1) return false;
            if (r > t0) t0 = r;
        } else {
            if (r < t0) return false;
            if (r < t1) t1 = r;
        }
    }
    CLIP_OUT[0] = x0 + t0 * dx;
    CLIP_OUT[1] = y0 + t0 * dy;
    CLIP_OUT[2] = x0 + t1 * dx;
    CLIP_OUT[3] = y0 + t1 * dy;
    return true;
}

/**
 * Samples pattern-tile origins from one shared world-space grid (multiples of `step`, offset only by
 * the global drift) rather than starting a fresh grid at each band's own corner — that's what keeps the
 * pattern continuous across band boundaries, since every band is just a different window into the same
 * infinite tiling instead of four independently-phased ones. Every segment is clipped to this band's own
 * (x,y,w,h) — see `clipSegmentToRect` — so nothing bleeds past this band's true edge.
 */
/** 패턴 한 칸의 선분 3개. 칸마다 다시 만들 이유가 없는 상수라 한 번만 펼쳐 둔다 — [x0,y0,x1,y1]×3. */
const HATCH_SEGMENTS = [
    -4 * SCALE, 18 * SCALE, 18 * SCALE, -4 * SCALE,
    -11 * SCALE, 11 * SCALE, 11 * SCALE, -11 * SCALE,
    3 * SCALE, 25 * SCALE, 25 * SCALE, 3 * SCALE,
];

function drawDiagonalHatch(g: Phaser.GameObjects.Graphics, x: number, y: number, w: number, h: number, driftY: number): void {
    const step = STORM.patternTile;
    g.lineStyle(STORM.hatchLineWidth, Palette.red[2], 0.55);
    g.beginPath();
    const firstCol = Math.floor(x / step) - 1;
    const lastCol = Math.ceil((x + w) / step) + 1;
    const firstRow = Math.floor((y - driftY) / step) - 1;
    const lastRow = Math.ceil((y + h - driftY) / step) + 1;
    const xmax = x + w, ymax = y + h;
    for (let ry = firstRow; ry <= lastRow; ry++) {
        for (let rx = firstCol; rx <= lastCol; rx++) {
            const ox = rx * step, oy = ry * step + driftY;
            for (let s = 0; s < HATCH_SEGMENTS.length; s += 4) {
                if (!clipSegmentToRect(
                    ox + HATCH_SEGMENTS[s]!, oy + HATCH_SEGMENTS[s + 1]!,
                    ox + HATCH_SEGMENTS[s + 2]!, oy + HATCH_SEGMENTS[s + 3]!,
                    x, y, xmax, ymax,
                )) continue;
                g.moveTo(CLIP_OUT[0]!, CLIP_OUT[1]!);
                g.lineTo(CLIP_OUT[2]!, CLIP_OUT[3]!);
            }
        }
    }
    g.strokePath();
}
