/**
 * `RoomLifecyclePort` 구현. 방이 "경기를 시작한다"고 하면 여기서 world를 만들고 스케줄러에 올린다.
 *
 * 방은 world를 모르고 시뮬레이션은 방을 모른다. 둘을 아는 유일한 곳이 이 파일이다.
 */

import { RoomMode, TilePhysics, type GameSpawn, type MatchResultMessage, type ViolationSignal } from 'shared';
import { GAMEPLAY } from '../config/gameplay';
import { instantiateMap, type ServerMapBundle } from '../maps/map-loader';
import { NullReplayRecorder, type ReplayRecorder } from '../replay/recorder';
import type { GameStartInfo, Room, RoomLifecyclePort, RoomStartSnapshot } from '../rooms/room';
import type { Scheduler } from '../simulation/scheduler';
import { grantTaggerFrenzy, SkillId, type SkillRequest } from '../simulation/skills';
import { createWorld, emptyStats, type PlayerState } from '../simulation/world';
import { TrainingGround } from '../training/training-ground';
import { GameSession } from './game-session';
import type { RosterEntry } from './snapshot-view';

export interface GameLifecycleOptions {
    readonly bundle: ServerMapBundle;
    readonly serverId: string;
    readonly buildId: string;
    readonly scheduler: Scheduler;
    readonly lookupRoom: (roomId: string) => Room | null;
    readonly violationSink: (signal: ViolationSignal) => void;
    /** 경기가 끝나면 결과를 내보낸다. Redis outbox가 받는다. */
    readonly onMatchFinished?: (session: GameSession, result: MatchResultMessage) => void;
    /** 테스트에서 고정 seed를 넣기 위한 통로. 기본은 시각 기반이다. */
    readonly makeSeed?: (snapshot: RoomStartSnapshot) => number;
    /** 경기마다 새 레코더가 필요하다 — 인스턴스를 공유하면 두 경기가 한 파일에 섞인다. */
    readonly replayRecorderFactory?: () => ReplayRecorder;
}

/** 중앙에서 나선으로 훑어 처음 나오는 바닥 타일의 중심. 못 찾으면 중앙을 그대로 준다. */
function nearestFloorToCenter(
    initialMap: readonly (readonly TilePhysics[])[] | undefined,
    cols: number,
    tileSize: number,
): { x: number; y: number } {
    const center = Math.floor(cols / 2);
    const middle = { x: center * tileSize + tileSize / 2, y: center * tileSize + tileSize / 2 };
    if (initialMap === undefined) return middle;
    for (let radius = 0; radius < cols; radius += 1) {
        for (let dy = -radius; dy <= radius; dy += 1) {
            for (let dx = -radius; dx <= radius; dx += 1) {
                if (Math.max(Math.abs(dx), Math.abs(dy)) !== radius) continue;
                const tx = center + dx;
                const ty = center + dy;
                if (initialMap[ty]?.[tx] === undefined || initialMap[ty][tx] === TilePhysics.Wall) continue;
                return { x: tx * tileSize + tileSize / 2, y: ty * tileSize + tileSize / 2 };
            }
        }
    }
    return middle;
}

export class GameLifecycle implements RoomLifecyclePort {
    readonly #options: GameLifecycleOptions;
    readonly #sessions = new Map<string, GameSession>();
    /** 끝났지만 리플레이를 저장하는 중이라 결과를 아직 안 넘긴 경기들. */
    readonly #finishing = new Set<Promise<void>>();

    public constructor(options: GameLifecycleOptions) {
        this.#options = options;
    }

    /** 저장 중인 경기가 결과를 넘길 때까지 기다린다. 방이 먼저 닫힐 수 있어 방 수로는 알 수 없다. */
    public async settled(): Promise<void> {
        while (this.#finishing.size > 0) await Promise.allSettled([...this.#finishing]);
    }

    public session(roomId: string): GameSession | null {
        return this.#sessions.get(roomId) ?? null;
    }

    public startGame(snapshot: RoomStartSnapshot): GameStartInfo {
        const room = this.#options.lookupRoom(snapshot.roomId);
        if (room === null) throw new Error(`start requested for unknown room: ${snapshot.roomId}`);

        const map = instantiateMap(this.#options.bundle, snapshot.mapId);
        // 훈련장은 자기장이 닫히지 않는다. barrierSpeed가 0이면 inset이 0으로 고정돼(storm.ts)
        // 자기장 사각형이 맵 전체가 되므로, 시뮬레이션을 고치지 않고 데이터만으로 꺼진다.
        // The generated timeline also collapses tiles; stopping the storm alone
        // leaves training walls disappearing and emits continuous collapse events.
        const trainingMap = snapshot.mode === RoomMode.Training ? { ...map, barrierSpeed: 0, timeline: {} } : map;
        const seed = this.#options.makeSeed?.(snapshot) ?? Date.now();
        const players = this.#placePlayers(snapshot);
        const trainingGround = snapshot.mode === RoomMode.Training
            ? new TrainingGround(trainingMap, players.map((player) => player.playerId))
            : undefined;
        if (trainingGround !== undefined) players.push(...trainingGround.players);

        const world = createWorld({ map: trainingMap, players, seed });

        // 훈련장은 **아무도 술래가 아닌 상태**로 시작한다. 술래는 패드를 밟아서 되는 것이고,
        // 들어가자마자 술래가 되어 있으면 러너 연습을 하려던 사람이 영문을 모른다.
        // 표적이 술래로 뽑히는 것도 막는다.
        const tagger = snapshot.mode === RoomMode.Training
            ? null
            : players[world.nextRandomInt(players.length)] ?? players[0];
        if (snapshot.mode !== RoomMode.Training && tagger === undefined) {
            throw new Error('cannot start a game with no players');
        }
        if (tagger != null) {
            // 술래는 world의 PRNG로 고른다. Math.random을 쓰면 리플레이가 같은 경기를 재현하지 못한다.
            tagger.isTagger = true;
            grantTaggerFrenzy(world, tagger);
        }

        const roster: RosterEntry[] = snapshot.players.map((player) => ({
            playerId: player.playerId,
            nickname: room.nicknameOf(player.playerId) ?? `P${player.playerId}`,
        }));
        if (trainingGround !== undefined) roster.push(...trainingGround.roster);

        const session = new GameSession({
            room,
            world,
            matchId: snapshot.matchId,
            mode: snapshot.mode,
            roster,
            ...(trainingGround === undefined ? {} : { trainingGround }),
            violationSink: this.#options.violationSink,
            // 훈련장은 끝나지 않아 저장되는 일이 없다. 기록하면 메모리와 CPU만 쓴다.
            recorder: snapshot.mode === RoomMode.Training
                ? new NullReplayRecorder()
                : (this.#options.replayRecorderFactory ?? (() => new NullReplayRecorder()))(),
            // 방이 시작할 때 고정한 rules snapshot을 쓴다. 예전 snapshot에 필드가 없을 때만 현재
            // 기본값으로 보완한다.
            maxDurationTicks: typeof snapshot.rules.MAX_MATCH_DURATION_TICKS === 'number'
                ? snapshot.rules.MAX_MATCH_DURATION_TICKS
                : GAMEPLAY.MAX_MATCH_DURATION_TICKS,
            meta: {
                serverId: this.#options.serverId,
                buildId: this.#options.buildId,
                mapId: snapshot.mapId,
                mapBundleHash: this.#options.bundle.mapBundleHash,
            },
            onFinishing: (finishing) => {
                this.#finishing.add(finishing);
                void finishing.finally(() => this.#finishing.delete(finishing));
            },
            onFinished: (finished, result) => {
                // `finished.id`는 방 id다. 그런데 이 콜백은 리플레이 저장(await)이 끝난 뒤에 오므로,
                // 저장이 post-game + 카운트다운보다 오래 걸리면 그 사이 같은 방에서 **다음 경기가
                // 이미 시작**돼 있다. 그때 방 id로 지우면 끝난 경기가 아니라 지금 돌아가는 경기를
                // 스케줄러에서 빼 버린다 — world가 멈추니 아무도 잡히지 않고 경기가 끝나지도 않는다.
                // 등록된 것이 이 세션 본인일 때만 지운다.
                if (this.#sessions.get(finished.id) === finished) {
                    this.#sessions.delete(finished.id);
                    this.#options.scheduler.remove(finished.id);
                }
                this.#options.onMatchFinished?.(finished, result);
            },
        });

        this.#sessions.set(snapshot.roomId, session);
        this.#options.scheduler.add(session);

        return { startTick: 0, taggerId: tagger?.playerId ?? 0 };
    }

    public connectionChanged(roomId: string, playerId: number, connected: boolean): void {
        const session = this.#sessions.get(roomId);
        const player = session?.world.players.find((p) => p.playerId === playerId);
        if (player === undefined) return;
        player.connected = connected;
        // 재접속한 사람은 화면을 처음부터 다시 구성해야 하므로 다음 프레임을 full로 받는다.
        if (connected) session?.requestFullSnapshot(playerId);
    }

    /** 연결이 끊긴 순간 탈락시킨다. 자리 보존 만료와는 별개의 사건이다. */
    public participantDisconnected(roomId: string, ...playerIds: number[]): void {
        this.#sessions.get(roomId)?.eliminateDisconnected(...playerIds);
    }

    public participantRemoved(roomId: string, playerId: number, _reason: string): void {
        this.#sessions.get(roomId)?.eliminateDisconnected(playerId);
    }

    public queueSkill(roomId: string, request: SkillRequest): boolean {
        const session = this.#sessions.get(roomId);
        if (session === undefined) return false;
        session.queueSkill(request);
        return true;
    }

    public setEmoji(roomId: string, request: { playerId: number; emojiId: number }): boolean {
        const session = this.#sessions.get(roomId);
        if (session === undefined) return false;
        session.queueEmoji(request);
        return true;
    }

    public respawn(roomId: string, playerId: number): boolean {
        return this.#sessions.get(roomId)?.respawn(playerId) ?? false;
    }

    public requestFullSnapshot(roomId: string, playerId: number): void {
        this.#sessions.get(roomId)?.requestFullSnapshot(playerId);
    }

    /**
     * 결과 없이 세션만 내린다. 리플레이는 버린다 — 중간에 끊긴 기록은 재생해도 경기가 아니다.
     *
     * 훈련장은 생존자 수로 끝나지 않으므로(혼자 들어가면 첫 tick에 끝나 버린다) 이 경로가 유일한
     * 종료다. 경기 방도 마지막 사람이 나가면 계속 돌 이유가 없다.
     */
    public stopRoom(roomId: string): void {
        const session = this.#sessions.get(roomId);
        if (session === undefined) return;
        session.stop();
        this.#sessions.delete(roomId);
        this.#options.scheduler.remove(roomId);
    }

    /**
     * 시작 위치를 배정한다. MapBuilder가 인원수별로 미리 계산해 둔 좌표를 쓴다.
     *
     * `start_pos`는 이미 타일 중심의 픽셀 좌표다(`tools/MapBuilder/builder.py`가
     * `sx * tile_size + half_tile_size`로 만들어 내려보낸다). 여기서 다시 스케일하면 안 된다.
     * 배정 순서는 `playerId` 오름차순으로 고정한다. 무작위로 섞으면 리플레이가 재현되지 않는다.
     */
    /**
     * 참가자가 서는 자리. 시뮬레이션의 첫 배치와 카운트다운의 시작 연출(`game.starting.spawns`)이
     * **이 함수 하나를** 쓴다. 두 벌이 되면 연출이 보여 준 자리와 실제로 서는 자리가 갈라진다.
     */
    public startPositions(snapshot: RoomStartSnapshot): GameSpawn[] {
        const map = this.#options.bundle.maps[snapshot.mapId];
        const ids = snapshot.players.map((player) => player.playerId).sort((a, b) => a - b);
        const starts = map?.startPositions[ids.length] ?? [];
        // 인원수에 맞는 시작 위치가 없을 때의 자리. MapBuilder는 3인 이상만 만들기 때문에
        // 훈련장(1인)이 여기로 온다.
        //
        // 맵 중앙을 그대로 쓰면 안 된다 — 중앙이 벽인 맵이 있고(훈련장은 가운데가 칸막이다)
        // 벽 속에서 시작하면 첫 tick에 밀려나며 어디로 튈지 모른다. 중앙에서 바깥으로 훑어
        // 처음 나오는 바닥을 쓴다.
        const fallback = nearestFloorToCenter(map?.initialMap, map?.size ?? 0, this.#options.bundle.tileSize);
        return ids.map((playerId, index) => {
            const point = starts[index];
            return { playerId, x: point?.[0] ?? fallback.x, y: point?.[1] ?? fallback.y };
        });
    }

    #placePlayers(snapshot: RoomStartSnapshot): PlayerState[] {
        const players = [...snapshot.players].sort((a, b) => a.playerId - b.playerId);
        const spawns = this.startPositions(snapshot);

        return players.map((startPlayer, index) => {
            const playerId = startPlayer.playerId;
            const spawn = spawns[index]!;
            return {
                playerId,
                x: spawn.x,
                y: spawn.y,
                vx: 0,
                vy: 0,
                facingX: 0,
                facingY: 1,
                radius: GAMEPLAY.PLAYER_RADIUS_PX,
                sightRange: GAMEPLAY.SIGHT_RANGE_PX,
                // playerId is 1..8; palette colorIndex is intentionally 0..7.
                colorIndex: playerId - 1,
                alive: true,
                isTagger: false,
                connected: true,
                effects: {},
                cooldowns: {},
                // Recovery/legacy start snapshots can lack the field; Dash preserves the historical default.
                loadout: startPlayer.loadout ?? SkillId.Dash,
                emoji: null,
                stats: emptyStats(),
            } satisfies PlayerState;
        });
    }
}
