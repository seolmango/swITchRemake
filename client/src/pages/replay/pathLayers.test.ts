import { describe, expect, it, vi } from 'vitest';
import { createPathPainter, type PathSource, type PathStroke } from './pathLayers.ts';

/** x = 프레임 번호. 100에서 점멸, 200~209는 안 보인다. */
const source: PathSource = {
    pointAt: (_id, i) => (i >= 200 && i < 210 ? null : { x: i, y: 0, joined: i !== 0 && i !== 100 && i !== 210 }),
};

function setup() {
    const calls: [string, number][] = [];
    const layer = {
        beginPath: () => undefined, stroke: () => undefined,
        moveTo: (x: number) => { calls.push(['move', x]); },
        lineTo: (x: number) => { calls.push(['line', x]); },
    } as unknown as CanvasRenderingContext2D;
    const strokes: PathStroke[] = [{ id: 1, color: '#000', width: 2, layer }];
    const clear = vi.fn(() => { calls.length = 0; });
    const painter = createPathPainter();
    const paint = (position: number, key: readonly unknown[] = ['k']) =>
        painter(source, strokes, position, key, clear, (x, y) => [x, y]);
    return { calls, clear, paint };
}

describe('replay path layers', () => {
    it('only adds the new frames while playing forward', () => {
        const { calls, clear, paint } = setup();
        paint(3000);
        const full = calls.length;
        paint(3003);
        expect(calls.length - full).toBeLessThanOrEqual(3);
        expect(clear).toHaveBeenCalledTimes(1);
    });

    it('redraws from the start after a backward seek or a key change', () => {
        const { calls, clear, paint } = setup();
        paint(300);
        paint(150);
        expect(clear).toHaveBeenCalledTimes(2);
        expect(Math.max(...calls.map(([, x]) => x))).toBeLessThanOrEqual(150);
        paint(150, ['other selection']);
        expect(clear).toHaveBeenCalledTimes(3);
    });

    it('never bridges a flash or a gap, and draws up to the last point before them', () => {
        const { calls, paint } = setup();
        paint(300);
        const lines = calls.filter(([kind]) => kind === 'line').map(([, x]) => x);
        expect(lines).toContain(99);
        expect(lines).not.toContain(100);
        expect(lines).toContain(199);
        expect(lines).not.toContain(210);
        expect(calls.filter(([kind]) => kind === 'move').map(([, x]) => x)).toEqual([0, 100, 210]);
    });
});
