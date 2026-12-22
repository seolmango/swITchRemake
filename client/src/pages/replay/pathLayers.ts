/**
 * 동선 그림의 누적 층. 매 프레임 0 tick부터 다시 긋지 않도록, 지금까지 그은 것을 캔버스에 남기고
 * 늘어난 만큼만 덧긋는다. 되감거나 그리는 조건(`key`)이 바뀌면 처음부터다.
 *
 * 선은 층에 불투명하게 긋고 옅기는 층을 얹을 때 준다. 조각마다 반투명으로 그으면 이음매가 겹쳐 진해진다.
 */

/** 10Hz면 360px 그림에서 차이가 안 보인다. */
const STRIDE = 3;
/** 긴 path 하나는 긋는 값이 길이보다 빠르게 는다. 이만큼마다 끊어 긋는다. */
const CHUNK = 200;

export interface PathSource {
    pointAt(playerId: number, frameIndex: number): { x: number; y: number; joined: boolean } | null;
}

export interface PathStroke {
    id: number;
    color: string;
    width: number;
    layer: CanvasRenderingContext2D;
}

export function createPathPainter() {
    let key: readonly unknown[] = [];
    let drawn = -1;
    const pens = new Map<number, { x: number; y: number }>();

    return function paint(
        source: PathSource,
        strokes: readonly PathStroke[],
        position: number,
        nextKey: readonly unknown[],
        clear: () => void,
        toScreen: (x: number, y: number) => readonly [number, number],
    ): void {
        if (position < drawn || nextKey.length !== key.length || nextKey.some((value, i) => value !== key[i])) {
            clear();
            pens.clear();
            drawn = -1;
            key = nextKey;
        }
        for (const { id, color, width, layer } of strokes) {
            layer.strokeStyle = color;
            layer.lineWidth = width;
            layer.lineJoin = 'round';
            layer.lineCap = 'round';
            layer.beginPath();
            let segments = 0;
            let pen = pens.get(id);
            let penInPath = false;
            for (let i = drawn + 1; i <= position; i++) {
                const point = source.pointAt(id, i);
                if (!point) { pen = undefined; penInPath = false; continue; }
                if (!point.joined || !pen) { pen = { x: point.x, y: point.y }; penInPath = false; continue; }
                // 끊기기 직전 점은 솎지 않는다. 솎으면 점멸 출발점이 짧아진다.
                if (i % STRIDE !== 0 && source.pointAt(id, i + 1)?.joined) continue;
                if (!penInPath) layer.moveTo(...toScreen(pen.x, pen.y));
                layer.lineTo(...toScreen(point.x, point.y));
                pen = { x: point.x, y: point.y };
                penInPath = true;
                if (++segments >= CHUNK) {
                    layer.stroke();
                    layer.beginPath();
                    segments = 0;
                    penInPath = false;
                }
            }
            if (segments > 0) layer.stroke();
            if (pen) pens.set(id, pen); else pens.delete(id);
        }
        drawn = position;
    };
}
