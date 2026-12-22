import type Phaser from 'phaser';

/** Straight segments per rounded corner. `Graphics.arc` emits ~100 points whatever the size, and Phaser
 * re-tessellates the path every frame; 24 segments are indistinguishable at play zoom. */
const CORNER_SEGMENTS = 24;

type Point = readonly [number, number];

/**
 * Traces the outer boundary of a set of grid cells (adjacent cells merge into one outline — no internal
 * edges between them) via directed-edge boundary tracing: every grid edge where the cell on one side is
 * in the set and the other isn't becomes a directed unit segment, then segments are chained by matching
 * endpoints into closed loops. With this edge convention, outer boundaries come out clockwise and any
 * enclosed holes come out counter-clockwise "for free" — useful if a region ever wraps around itself,
 * though typical map tile clusters won't produce one.
 *
 * Returns loops in TILE-INDEX space (not px) — scale by TILE_SIZE before drawing.
 */
export function traceRegionOutlines(tiles: readonly (readonly [number, number])[]): Point[][] {
    const cells = new Map(tiles.map((tile) => [`${tile[0]},${tile[1]}`, tile]));
    const has = (x: number, y: number): boolean => cells.has(`${x},${y}`);
    interface Edge { from: Point; to: Point; direction: number }
    const edges: Edge[] = [];
    const edgesByStart = new Map<string, number[]>();
    const addEdge = (from: Point, to: Point, direction: number): void => {
        const key = `${from[0]},${from[1]}`;
        const outgoing = edgesByStart.get(key) ?? [];
        outgoing.push(edges.length);
        edgesByStart.set(key, outgoing);
        edges.push({ from, to, direction });
    };
    for (const [x, y] of cells.values()) {
        if (!has(x, y - 1)) addEdge([x, y], [x + 1, y], 0);
        if (!has(x + 1, y)) addEdge([x + 1, y], [x + 1, y + 1], 1);
        if (!has(x, y + 1)) addEdge([x + 1, y + 1], [x, y + 1], 2);
        if (!has(x - 1, y)) addEdge([x, y + 1], [x, y], 3);
    }

    const loops: Point[][] = [];
    const consumed = new Set<number>();
    // Two diagonally touching cells have two outgoing edges at their shared vertex.
    // Keep both, and turn right first to stay on the same silhouette. A single-edge
    // map overwrote one branch and could enter a cycle that never reached its start.
    const turnPriority = [1, 0, 3, 2]; // clockwise directions: right, straight, left, back
    for (let initial = 0; initial < edges.length; initial++) {
        if (consumed.has(initial)) continue;
        const start = edges[initial]!.from;
        const loop: Point[] = [];
        let current = initial;
        let closed = false;
        while (!consumed.has(current)) {
            consumed.add(current);
            const edge = edges[current]!;
            loop.push(edge.from);
            if (edge.to[0] === start[0] && edge.to[1] === start[1]) {
                closed = true;
                break;
            }
            const next = (edgesByStart.get(`${edge.to[0]},${edge.to[1]}`) ?? [])
                .filter((candidate) => !consumed.has(candidate))
                .sort((a, b) => turnPriority.indexOf((edges[a]!.direction - edge.direction + 4) % 4)
                    - turnPriority.indexOf((edges[b]!.direction - edge.direction + 4) % 4))[0];
            if (next === undefined) break;
            current = next;
        }
        if (closed && loop.length >= 3) loops.push(simplifyCollinear(loop));
    }
    return loops;
}

/** Drops vertices where the loop just passes straight through (incoming/outgoing edge collinear) — a
 * long straight run of unit tile-edges otherwise leaves redundant 0°-turn vertices in the path for no
 * benefit (each is a plain lineTo, not a real corner). Turned out not to be the cause of a stroke
 * rendering bug investigated alongside this (see SmokeLayer.drawLine's first-cycle-after-clear note),
 * but it's a legitimate simplification on its own, so it stays. */
function simplifyCollinear(loop: Point[]): Point[] {
    const n = loop.length;
    if (n < 3) return loop;
    const out: Point[] = [];
    for (let i = 0; i < n; i++) {
        const prev = loop[(i - 1 + n) % n]!;
        const cur = loop[i]!;
        const next = loop[(i + 1) % n]!;
        const d1 = dirOf(prev, cur), d2 = dirOf(cur, next);
        const cross = d1[0] * d2[1] - d1[1] * d2[0];
        const dot = d1[0] * d2[0] + d1[1] * d2[1];
        const isStraightThrough = Math.abs(cross) < 1e-9 && dot > 0;
        if (!isStraightThrough) out.push(cur);
    }
    return out.length >= 3 ? out : loop;
}

const dirOf = (a: Point, b: Point): Point => {
    const dx = b[0] - a[0], dy = b[1] - a[1];
    const len = Math.hypot(dx, dy) || 1;
    return [dx / len, dy / len];
};

/**
 * Appends one closed loop of an axis-aligned (orthogonal) polygon to the graphics' current path,
 * rounding convex (outward) corners with `radius` and leaving concave (reflex) corners sharp. Every
 * edge here is guaranteed horizontal or vertical (loops come from `traceRegionOutlines`), which is what
 * makes the corner-cut-and-arc construction exact instead of an approximation.
 */
export function traceOrthogonalRoundedLoop(g: Phaser.GameObjects.Graphics, pts: readonly Point[], radius: number): void {
    const n = pts.length;
    if (n < 3) return;
    const dirs: Point[] = pts.map((p, i) => dirOf(p, pts[(i + 1) % n]!));

    const incoming0 = dirs[n - 1]!, outgoing0 = dirs[0]!;
    const p0 = pts[0]!;
    const cross0 = incoming0[0] * outgoing0[1] - incoming0[1] * outgoing0[0];
    if (cross0 > 0) {
        g.moveTo(p0[0] - incoming0[0] * radius, p0[1] - incoming0[1] * radius);
    } else {
        g.moveTo(p0[0], p0[1]);
    }

    for (let i = 0; i < n; i++) {
        const incoming = dirs[(i - 1 + n) % n]!;
        const outgoing = dirs[i]!;
        const v = pts[i]!;
        const cross = incoming[0] * outgoing[1] - incoming[1] * outgoing[0];
        if (cross > 0) {
            const pa: Point = [v[0] - incoming[0] * radius, v[1] - incoming[1] * radius];
            const pb: Point = [v[0] + outgoing[0] * radius, v[1] + outgoing[1] * radius];
            const center: Point = [pa[0] + outgoing[0] * radius, pa[1] + outgoing[1] * radius];
            g.lineTo(pa[0], pa[1]);
            const a0 = Math.atan2(pa[1] - center[1], pa[0] - center[0]);
            // A convex corner of an orthogonal polygon is always a quarter turn from pa to pb.
            for (let s = 1; s < CORNER_SEGMENTS; s++) {
                const a = a0 + (Math.PI / 2) * (s / CORNER_SEGMENTS);
                g.lineTo(center[0] + Math.cos(a) * radius, center[1] + Math.sin(a) * radius);
            }
            g.lineTo(pb[0], pb[1]);
        } else {
            g.lineTo(v[0], v[1]);
        }
    }
    g.closePath();
}

/** Corner direction (from the tile centre), clockwise from top-left, and the arc's start angle. */
const TILE_CORNERS = [
    [-1, -1, Math.PI],
    [1, -1, Math.PI * 1.5],
    [1, 1, 0],
    [-1, 1, Math.PI * 0.5],
] as const;

/**
 * Fills a set of grid cells with the current fill style, one convex piece per cell. Phaser fills every
 * path on its own and has no notion of holes, so filling the outline loops painted enclosed cells that
 * are not in the set.
 *
 * `has` describes the whole silhouette (which may be more than `tiles`, e.g. one alpha group of a cloud):
 * a corner is rounded exactly where the outline loop rounds it — when neither edge neighbour there is
 * part of the silhouette. Neighbouring pieces therefore share their full edge: no seam, no overlap.
 */
export function fillRoundedTiles(
    g: Phaser.GameObjects.Graphics,
    tiles: readonly Point[],
    has: (x: number, y: number) => boolean,
    tileSize: number,
    radius: number,
): void {
    for (const [x, y] of tiles) {
        const left = x * tileSize, top = y * tileSize;
        const round = TILE_CORNERS.map(([dx, dy]) => !has(x + dx, y) && !has(x, y + dy));
        if (!round.includes(true)) {
            g.fillRect(left, top, tileSize, tileSize);
            continue;
        }
        g.beginPath();
        TILE_CORNERS.forEach(([dx, dy, start], corner) => {
            const px = left + (dx > 0 ? tileSize : 0), py = top + (dy > 0 ? tileSize : 0);
            const to = corner === 0 ? g.moveTo.bind(g) : g.lineTo.bind(g);
            if (!round[corner]) {
                to(px, py);
                return;
            }
            const cx = px - dx * radius, cy = py - dy * radius;
            for (let s = 0; s <= CORNER_SEGMENTS; s++) {
                const a = start + (Math.PI / 2) * (s / CORNER_SEGMENTS);
                const vx = cx + Math.cos(a) * radius, vy = cy + Math.sin(a) * radius;
                if (s === 0) to(vx, vy);
                else g.lineTo(vx, vy);
            }
        });
        g.closePath();
        g.fillPath();
    }
}
