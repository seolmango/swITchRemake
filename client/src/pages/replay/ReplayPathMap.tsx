import React, { useEffect, useRef } from 'react';
import { useTranslation } from 'react-i18next';
import { TILE_PX, TilePhysics } from 'shared';
import type { MapView } from '../../game/types.ts';
import type { ReplayAnalysis } from '../../replay/analysis.ts';
import type { ParticipantInfo } from './replayText.ts';
import { createPathPainter, type PathStroke } from './pathLayers.ts';

interface ReplayPathMapProps {
    analysis: ReplayAnalysis;
    position: number;
    map: MapView | null;
    participants: ReadonlyMap<number, ParticipantInfo>;
    focusId: number | null;
    theme: number;
}

const SIZE = 360;

/** 색은 CSS 변수에서 읽는다. 색약 모드가 바꾼 값(수풀·플레이어)이 여기에도 그대로 들어온다. */
function cssColor(name: string, fallback: string): string {
    const value = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return value || fallback;
}

/**
 * 경기를 위에서 내려다본 동선. 고른 사람이 있으면 그 사람의 길만 진하게 그리고 나머지는 옅게 둔다.
 * 탈락한 자리는 ×로 남는다 — "어디서 잡혔나"는 장면을 다시 보지 않아도 여기서 읽혀야 한다.
 */
export const ReplayPathMap: React.FC<ReplayPathMapProps> = ({ analysis, position, map, participants, focusId, theme }) => {
    const { t } = useTranslation();
    const canvasRef = useRef<HTMLCanvasElement>(null);
    /** 화면 밖 캔버스들과 그 위에 무엇이 그려져 있는지. 화면이 사는 동안 다시 쓴다. */
    const cacheRef = useRef<{
        terrain: HTMLCanvasElement; terrainKey: unknown[]; weak: HTMLCanvasElement; strong: HTMLCanvasElement;
        paint: ReturnType<typeof createPathPainter>;
    } | null>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        const ctx = canvas?.getContext('2d');
        if (!canvas || !ctx || !map) return;
        const cache = cacheRef.current ??= {
            terrain: document.createElement('canvas'), terrainKey: [],
            weak: document.createElement('canvas'), strong: document.createElement('canvas'),
            paint: createPathPainter(),
        };
        const ratio = window.devicePixelRatio || 1;
        // 크기를 다시 넣으면 값이 같아도 캔버스가 새로 잡힌다. 바뀔 때만 넣는다.
        const resize = (target: HTMLCanvasElement) => {
            const pixels = Math.round(SIZE * ratio);
            if (target.width !== pixels || target.height !== pixels) target.width = target.height = pixels;
        };
        resize(canvas);
        ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
        const worldW = map.cols * TILE_PX, worldH = map.rows * TILE_PX;
        const scale = SIZE / Math.max(worldW, worldH);
        const offsetX = (SIZE - worldW * scale) / 2, offsetY = (SIZE - worldH * scale) / 2;
        const toScreen = (x: number, y: number) => [offsetX + x * scale, offsetY + y * scale] as const;

        const floor = cssColor('--theme-field', theme === 1 ? '#222' : '#f4f4f4');
        const wall = cssColor('--theme-muted', '#888');
        const bush = cssColor('--color-grass-1', '#9c6');
        const gas = cssColor('--color-smoke-1', '#bbb');
        const text = cssColor('--theme-text', '#000');
        const terrainKey = [map, ratio, floor, wall, bush, gas];
        if (terrainKey.some((value, i) => value !== cache.terrainKey[i])) {
            resize(cache.terrain);
            const back = cache.terrain.getContext('2d')!;
            back.setTransform(ratio, 0, 0, ratio, 0, 0);
            back.clearRect(0, 0, SIZE, SIZE);
            const tile = TILE_PX * scale;
            for (let row = 0; row < map.rows; row++) {
                for (let col = 0; col < map.cols; col++) {
                    const physics = map.tiles[row]?.[col];
                    back.fillStyle = physics === TilePhysics.Wall ? wall : physics === TilePhysics.Bush ? bush : physics === TilePhysics.Gas ? gas : floor;
                    // 0.5px 겹쳐 그려 타일 사이 머리카락 같은 틈을 없앤다.
                    back.fillRect(offsetX + col * tile, offsetY + row * tile, tile + 0.5, tile + 0.5);
                }
            }
            cache.terrainKey = terrainKey;
        }

        resize(cache.weak);
        resize(cache.strong);
        const weak = cache.weak.getContext('2d')!, strong = cache.strong.getContext('2d')!;
        for (const layer of [weak, strong]) layer.setTransform(ratio, 0, 0, ratio, 0, 0);
        const order = [...analysis.participantIds].sort((a, b) => Number(a === focusId) - Number(b === focusId));
        const strokes: PathStroke[] = order.map((id) => {
            const emphasised = focusId === null || id === focusId;
            return { id, color: participants.get(id)?.stroke ?? text, width: emphasised ? 2.5 : 1.5, layer: emphasised ? strong : weak };
        });
        cache.paint(
            analysis, strokes, position,
            [analysis, map, ratio, focusId, ...strokes.map((stroke) => stroke.color)],
            () => { for (const layer of [weak, strong]) layer.clearRect(0, 0, SIZE, SIZE); },
            toScreen,
        );

        ctx.clearRect(0, 0, SIZE, SIZE);
        ctx.drawImage(cache.terrain, 0, 0, SIZE, SIZE);
        ctx.globalAlpha = 0.35;
        ctx.drawImage(cache.weak, 0, 0, SIZE, SIZE);
        ctx.globalAlpha = 1;
        ctx.drawImage(cache.strong, 0, 0, SIZE, SIZE);

        // 탈락 자리
        const currentTick = analysis.states[position]?.tick ?? 0;
        ctx.lineWidth = 2.5;
        for (const event of analysis.events) {
            if (event.tick > currentTick) break;
            if (event.kind !== 'elimination' || event.x === undefined || event.y === undefined) continue;
            const [sx, sy] = toScreen(event.x, event.y);
            ctx.strokeStyle = text;
            ctx.beginPath();
            ctx.moveTo(sx - 5, sy - 5); ctx.lineTo(sx + 5, sy + 5);
            ctx.moveTo(sx + 5, sy - 5); ctx.lineTo(sx - 5, sy + 5);
            ctx.stroke();
        }

        // 지금 위치
        for (const player of analysis.states[position]?.players ?? []) {
            const info = participants.get(player.id);
            const [sx, sy] = toScreen(player.x, player.y);
            ctx.beginPath();
            ctx.arc(sx, sy, player.id === focusId ? 7 : 5, 0, Math.PI * 2);
            ctx.fillStyle = info?.fill ?? floor;
            ctx.fill();
            ctx.lineWidth = player.isTagger ? 3 : 2;
            ctx.strokeStyle = player.isTagger ? cssColor('--semantic-bad', '#c00') : info?.stroke ?? text;
            ctx.stroke();
        }
    }, [analysis, position, map, participants, focusId, theme]);

    return (
        <figure className="replay-pathmap">
            {map
                ? <canvas ref={canvasRef} style={{ width: SIZE, height: SIZE }} role="img" aria-label={t('replay.analysis.pathMapLabel')}/>
                : <p className="replay-empty">{t('common.loading')}</p>}
            <figcaption>{t(focusId === null ? 'replay.analysis.pathAll' : 'replay.analysis.pathFocus')}</figcaption>
        </figure>
    );
};
