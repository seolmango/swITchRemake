import { TilePhysics } from '../types.ts';

/** The map bundle's `timeline`: tick → tile changes, the same data the server applies. */
export type MapTimeline = Readonly<Record<string, readonly (readonly [number, number, number])[]>>;

interface GasPeriod {
    /** First tick the tile is gas (0 = from the start). */
    readonly born: number;
    /** First tick it no longer is. Infinity = never. */
    end: number;
    /** `born` of the earliest period in the same cloud (touching in space and overlapping in time). */
    since: number;
}

/** Precomputed once per map: when every tile is gas. Ticks are the snapshot's, so no clock of its own. */
export interface SmokeSchedule {
    /**
     * 1 → 0: how much of this cloud's lifetime is left at `tick`. null = nothing to show (the gas never
     * ends, or the timeline has no gas on these tiles at that tick).
     *
     * The end is the latest disappearance among the tiles, and the start is shared by the whole cloud,
     * so a cloud that shrinks or splits as tiles peel off can only move the gauge down.
     */
    remainingAt(tiles: readonly (readonly [number, number])[], tick: number): number | null;
}

export function buildSmokeSchedule(
    initial: readonly (readonly number[])[],
    timeline: MapTimeline,
): SmokeSchedule {
    const periods = new Map<string, GasPeriod[]>();
    const open = new Map<string, GasPeriod>();
    const begin = (key: string, born: number): void => {
        const period = { born, end: Infinity, since: born };
        open.set(key, period);
        const list = periods.get(key);
        if (list) list.push(period);
        else periods.set(key, [period]);
    };

    initial.forEach((row, y) => row.forEach((physics, x) => {
        if (physics === TilePhysics.Gas) begin(`${x},${y}`, 0);
    }));
    // The simulation's first step is tick 1, so an entry below that is never applied.
    for (const tick of Object.keys(timeline).map(Number).filter((t) => t >= 1).sort((a, b) => a - b)) {
        for (const [x, y, physics] of timeline[tick]!) {
            const key = `${x},${y}`;
            const current = open.get(key);
            if (physics === TilePhysics.Gas) {
                if (!current) begin(key, tick);
            } else if (current) {
                current.end = tick;
                open.delete(key);
            }
        }
    }
    shareCloudStart(periods);

    return {
        remainingAt(tiles, tick) {
            let end = -Infinity, since = 0;
            for (const [x, y] of tiles) {
                const period = periods.get(`${x},${y}`)?.find((p) => p.born <= tick && tick < p.end);
                if (!period || period.end < end) continue;
                since = period.end === end ? Math.min(since, period.since) : period.since;
                end = period.end;
            }
            if (end === -Infinity || end === Infinity) return null;
            return Math.max(0, Math.min(1, (end - tick) / (end - since)));
        },
    };
}

/** Flood fill over (tile, period) pairs: 8-neighbours whose periods overlap belong to one cloud. */
function shareCloudStart(periods: ReadonlyMap<string, readonly GasPeriod[]>): void {
    const seen = new Set<GasPeriod>();
    for (const [key, list] of periods) {
        for (const first of list) {
            if (seen.has(first)) continue;
            seen.add(first);
            const cloud: GasPeriod[] = [];
            const stack: [string, GasPeriod][] = [[key, first]];
            while (stack.length > 0) {
                const [at, period] = stack.pop()!;
                cloud.push(period);
                const [x, y] = at.split(',').map(Number) as [number, number];
                for (let dy = -1; dy <= 1; dy++) {
                    for (let dx = -1; dx <= 1; dx++) {
                        const neighbour = `${x + dx},${y + dy}`;
                        for (const other of periods.get(neighbour) ?? []) {
                            if (seen.has(other) || other.born >= period.end || period.born >= other.end) continue;
                            seen.add(other);
                            stack.push([neighbour, other]);
                        }
                    }
                }
            }
            const since = Math.min(...cloud.map((p) => p.born));
            for (const period of cloud) period.since = since;
        }
    }
}
