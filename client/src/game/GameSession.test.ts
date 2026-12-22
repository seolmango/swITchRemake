// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { decodeSnapshot, encodeSnapshot, JSON_MESSAGE_VERSION, RoomMode, RoomState, type Snapshot, type SnapshotPlayer } from 'shared';
import { gameSession } from './GameSession.ts';

class TestSocket extends EventTarget {
    static OPEN = 1;
    static CONNECTING = 0;
    static current: TestSocket;
    readyState = 1;
    send = vi.fn();
    constructor() { super(); TestSocket.current = this; }
    close() { this.readyState = 3; }
    message(type: string, payload: unknown) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ v: JSON_MESSAGE_VERSION, type, payload, eventId: 1, serverTick: 1 }) }));
    }
}
const player = (id: number, isTagger: boolean): SnapshotPlayer => ({
    id, isTagger, colorIndex: id - 1, x: 100, y: 100, facingX: 1, facingY: 0, obscured: false, effects: {},
});
const snapshot = (fields: Partial<Snapshot> = {}): Snapshot => ({ version: 1, full: false, tick: 1, ...fields });
const lobby = (role = 'player') => ({
    selfId: 1, hostId: 1, roomName: 'training', mapId: 'training', mode: RoomMode.Training,
    capacity: 8, locked: false, startLockMs: 0,
    players: [{ playerId: 1, slot: 1, nickname: 'self', colorIndex: 0, guest: true, role, skills: ['dash'], stats: null }],
});

describe('training session authoritative snapshot transitions', () => {
    beforeEach(async () => {
        vi.stubGlobal('WebSocket', TestSocket);
        const connected = gameSession.connect({ roomId: 'training', roomCode: '1234', ticket: 'test', wsPath: 'ws://localhost/game-ws', expiresAt: Date.now() + 30_000 });
        TestSocket.current.message('auth.ok', { roomId: 'training', playerId: 1, roomState: RoomState.Playing, role: 'player', mapBundleHash: 'test' });
        await connected;
        TestSocket.current.message('lobby.state', lobby());
        gameSession.updateHudSnapshot(snapshot({ roster: [{ id: 1, nickname: 'self' }, { id: 2, nickname: 'dummy' }], players: [player(1, false), player(2, false)] }));
    });
    afterEach(() => { gameSession.disconnect(); vi.unstubAllGlobals(); });

    it('publishes multiple taggers and clears explicit runner flags immediately', () => {
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, true), player(2, true)] }));
        expect(gameSession.getSnapshot().trainingPlayers.map((entry) => entry.isTagger)).toEqual([true, true]);
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, false), player(2, true)] }));
        expect(gameSession.getSnapshot().trainingPlayers.map((entry) => entry.isTagger)).toEqual([false, true]);
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, false), player(2, false)] }));
        expect(gameSession.getSnapshot().taggerId).toBeNull();
        expect(gameSession.getSnapshot().trainingPlayers.every((entry) => !entry.isTagger)).toBe(true);
    });

    it('follows the room state carried by lobby.state and keeps the last one when it is absent', () => {
        // 경기 중에 들어온 대기자는 game.ended를 받지 않는다. 대기실 복귀는 lobby.state로만 안다.
        expect(gameSession.getSnapshot().roomState).toBe(RoomState.Playing);
        TestSocket.current.message('lobby.state', { ...lobby(), roomState: RoomState.Waiting });
        expect(gameSession.getSnapshot().roomState).toBe(RoomState.Waiting);
        TestSocket.current.message('lobby.state', lobby());
        expect(gameSession.getSnapshot().roomState).toBe(RoomState.Waiting);
    });

    it('forgets a match that ended while disconnected, but not on the normal or countdown path', () => {
        const match = (roomState: string) => ({ ...lobby(), mode: RoomMode.Match, roomState });
        const start = () => {
            TestSocket.current.message('game.starting', { startsAtTick: 1, countdownMs: 3000, mapId: 'm', gameplay: {} });
            TestSocket.current.message('game.started', { startTick: 1, taggerId: 2 });
        };
        TestSocket.current.message('game.starting', { startsAtTick: 1, countdownMs: 3000, mapId: 'm', gameplay: {} });
        TestSocket.current.message('lobby.state', match(RoomState.Countdown));
        expect(gameSession.getSnapshot().starting).not.toBeNull();

        start();
        TestSocket.current.message('lobby.state', match(RoomState.PostGame));
        expect(gameSession.getSnapshot()).toMatchObject({ starting: null, started: null, taggerId: null, ended: null });

        // 정상 순서: game.ended가 먼저 오고 결과는 그대로 남는다.
        start();
        TestSocket.current.message('game.ended', { matchId: 'x', winnerIds: [1], returnsAt: 1 });
        TestSocket.current.message('lobby.state', match(RoomState.PostGame));
        TestSocket.current.message('lobby.state', match(RoomState.Waiting));
        expect(gameSession.getSnapshot().ended?.matchId).toBe('x');

        // 훈련장은 건드리지 않는다.
        start();
        TestSocket.current.message('lobby.state', { ...lobby(), roomState: RoomState.Waiting });
        expect(gameSession.getSnapshot().started).not.toBeNull();
    });

    it('does not confuse hidden players with elimination and revives on reappearance', () => {
        TestSocket.current.message('player.eliminated', { playerId: 1 });
        gameSession.updateHudSnapshot(snapshot({ players: [] }));
        expect(gameSession.getSnapshot().trainingPlayers.map((entry) => entry.alive)).toEqual([false, true]);
        TestSocket.current.message('lobby.state', lobby('spectator'));
        expect(gameSession.getSnapshot().role).toBe('spectator');
        TestSocket.current.message('lobby.state', lobby());
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, false)] }));
        expect(gameSession.getSnapshot().role).toBe('player');
        expect(gameSession.getSnapshot().trainingPlayers[0]?.alive).toBe(true);
    });

    it('preserves optional player and cooldown sections on partial frames', () => {
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, true)], cooldowns: [{ slot: 0, remainingMs: 1500 }] }));
        gameSession.updateHudSnapshot(snapshot());
        expect(gameSession.getSnapshot().trainingPlayers[0]?.isTagger).toBe(true);
        expect(gameSession.getSnapshot().cooldowns).toEqual([{ slot: 0, remainingMs: 1500 }]);
        gameSession.updateHudSnapshot(snapshot({ players: [], cooldowns: [] }));
        expect(gameSession.getSnapshot().taggerId).toBe(1);
        expect(gameSession.getSnapshot().cooldowns).toEqual([]);
    });

    it('retains initial roster until the lazy game page subscribes', () => {
        const socket = TestSocket.current;
        socket.dispatchEvent(new MessageEvent('message', { data: encodeSnapshot(snapshot({ full: true, roster: [{ id: 1, nickname: 'self' }], players: [player(1, false)] })) }));
        socket.dispatchEvent(new MessageEvent('message', { data: encodeSnapshot(snapshot({ tick: 2, players: [player(1, true)] })) }));
        const received = vi.fn();
        const unsubscribe = gameSession.subscribeSnapshots(received);
        expect(received).toHaveBeenCalledTimes(1);
        const initial = decodeSnapshot(received.mock.calls[0]![0] as ArrayBuffer);
        expect(initial.roster).toEqual([{ id: 1, nickname: 'self' }]);
        expect(initial.players?.[0]?.isTagger).toBe(true);
        unsubscribe();
    });

    it('blocks movement after elimination changes the client role to spectator', () => {
        const input = { sequence: 1, left: false, right: true, up: false, down: false, heldActions: 0 };
        expect(gameSession.sendInput(input)).toBe(true);
        TestSocket.current.message('lobby.state', lobby('spectator'));
        expect(gameSession.sendInput(input)).toBe(false);
    });

    it('keeps the publicly announced new tagger even when its position is hidden', () => {
        TestSocket.current.message('game.started', { startTick: 1, taggerId: 1 });
        TestSocket.current.message('player.tagged', { playerId: 2, by: 3 });
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, false)] }));
        expect(gameSession.getSnapshot().taggerId).toBe(2);
        gameSession.updateHudSnapshot(snapshot({ players: [player(1, false)] }));
        expect(gameSession.getSnapshot().taggerId).toBe(2);
    });
});
