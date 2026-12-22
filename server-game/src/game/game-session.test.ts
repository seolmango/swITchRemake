import assert from 'node:assert/strict';
import { test } from 'node:test';

import { decodeSnapshot, RoomMode, SkillId, SkillRejection, SkillSlot, TilePhysics, ViolationKind, type ViolationSignal } from 'shared';
import { EMOJI_DISPLAY_MS } from '../config/gameplay';
import { NETWORK, SIMULATION_STEP_MS, SNAPSHOT_INTERVAL_TICKS } from '../config/network';
import type { ReplayRecorder } from '../replay/recorder';
import { msToTicks } from '../simulation/effects';
import type { Room } from '../rooms/room';
import { stepWorld } from '../simulation/step';
import { Scheduler } from '../simulation/scheduler';
import { mapFromRows, makePlayer, makeWorld } from '../simulation/testing';
import { GameSession } from './game-session';

test('all three players receive an initial full snapshot at every scheduler phase', () => {
    for (let phase = 0; phase < SNAPSHOT_INTERVAL_TICKS; phase += 1) {
        let now = 0;
        const scheduler = new Scheduler(() => now);
        scheduler.advance();
        for (let tick = 0; tick < phase; tick += 1) {
            now += SIMULATION_STEP_MS;
            scheduler.advance();
        }
        const sent = new Map([1, 2, 3].map((id) => [id, [] as ArrayBuffer[]]));
        const roster = [1, 2, 3].map((playerId) => ({ playerId, nickname: `P${playerId}` }));
        const room = {
            id: 'room',
            participants: () => [],
            resolvedInputs: () => [],
            sendSkillRejected: () => undefined,
            markEliminated: () => true,
            broadcastTagged: () => undefined,
            broadcastBlinked: () => undefined,
            broadcastSkillArea: () => undefined,
            finishGame: () => true,
            snapshotTargets: () => roster.map(({ playerId }) => ({
                playerId,
                access: 'filtered' as const,
                connection: {
                    bufferedBytes: () => 0,
                    sendBinary: (payload: ArrayBuffer) => sent.get(playerId)!.push(payload),
                },
            })),
        } as unknown as Room;
        const world = makeWorld(mapFromRows([
            '############', '#..........#', '#..........#', '#..........#', '############',
        ]), [makePlayer(1, 1, 1), makePlayer(2, 5, 1), makePlayer(3, 9, 3)]);
        const session = new GameSession({
            room, world, roster, matchId: `match-phase-${phase}`, mode: RoomMode.Match,
            violationSink: () => undefined,
            meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
            onFinished: () => undefined,
        });
        scheduler.add(session);
        for (let tick = 0; tick < SNAPSHOT_INTERVAL_TICKS * 2; tick += 1) {
            now += SIMULATION_STEP_MS;
            scheduler.advance();
        }
        for (const [playerId, frames] of sent) {
            assert.equal(frames.length, 2, `phase ${phase}, player ${playerId}`);
            const first = decodeSnapshot(frames[0]!);
            assert.equal(first.full, true, `phase ${phase}, player ${playerId} must initialize before deltas`);
            assert.ok(first.map);
            assert.deepEqual(first.roster, roster.map(({ playerId: id, nickname }) => ({ id, nickname })));
            assert.equal(first.selfId, playerId);
            assert.ok(first.players?.some((player) => player.id === playerId));
            assert.equal(decodeSnapshot(frames[1]!).full, false, 'subsequent snapshots retain delta encoding');
        }
    }
});

test('a four-player match immediately replaces a disconnected tagger', () => {
    const tagged: number[] = [];
    const replayEvents: { kind: string; playerId: number }[] = [];
    const room = {
        id: 'room',
        participants: () => [1, 2, 3, 4].map((playerId) => ({ playerId, userId: playerId, nickname: `P${playerId}`, guest: false, colorIndex: playerId - 1 })),
        broadcastTagged: (playerId: number) => tagged.push(playerId),
        finishGame: () => { throw new Error('three survivors must continue playing'); },
    } as unknown as Room;
    const world = makeWorld(mapFromRows([
        '############', '#..........#', '#..........#', '#..........#', '############',
    ]), [makePlayer(1, 1, 1, { isTagger: true }), makePlayer(2, 4, 1), makePlayer(3, 7, 1), makePlayer(4, 10, 3)]);
    world.tick = 50;
    const session = new GameSession({
        room, world, matchId: 'four-player', mode: RoomMode.Match,
        roster: [1, 2, 3, 4].map((playerId) => ({ playerId, nickname: `P${playerId}` })),
        violationSink: () => undefined,
        recorder: { begin: () => undefined, writeFrame: () => undefined, writeVisibility: () => undefined, writeEvent: (_tick, event) => replayEvents.push(event), finish: async () => null, abort: () => undefined },
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' }, onFinished: () => undefined,
    });
    assert.equal(session.eliminateDisconnected(1), true);
    const livingTaggers = world.players.filter((player) => player.alive && player.isTagger);
    assert.equal(livingTaggers.length, 1, 'an active match cannot wait through the rotation cooldown without a tagger');
    assert.equal(world.players.filter((player) => player.isTagger).length, 1, 'the departed tagger flag is cleared');
    assert.deepEqual(tagged, [livingTaggers[0]!.playerId]);
    assert.equal(world.taggerChangedAtTick, 50);
    assert.ok(livingTaggers[0]!.effects.frenzy);
    assert.deepEqual(replayEvents.map((event) => event.kind), ['eliminated', 'tagged']);
    session.eliminateDisconnected(1);
    assert.equal(tagged.length, 1, 'duplicate disconnect cannot rotate the tagger again');
});

test('a failed queued skill is returned to its requester at the tick boundary', () => {
    const rejected: { playerId: number; slot: number; reason: string }[] = [];
    const room = {
        id: 'room',
        participants: () => [1, 2, 3].map((playerId) => ({
            playerId,
            userId: playerId,
            nickname: `P${playerId}`,
            colorIndex: playerId - 1,
            guest: false,
        })),
        resolvedInputs: () => [],
        sendSkillRejected: (playerId: number, slot: number, reason: string) => {
            rejected.push({ playerId, slot, reason });
        },
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [],
    } as unknown as Room;
    const world = makeWorld(mapFromRows([
        '############',
        '#..........#',
        '#..........#',
        '#..........#',
        '############',
    ]), [
        makePlayer(1, 1, 1, { loadout: SkillId.Exhaust }),
        makePlayer(2, 8, 1),
        makePlayer(3, 8, 3),
    ]);
    const session = new GameSession({
        room,
        world,
        matchId: 'match',
        mode: RoomMode.Match,
        roster: [],
        violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });

    session.queueSkill({ playerId: 1, slot: SkillSlot.Movement });
    session.step();

    assert.deepEqual(rejected, [{
        playerId: 1,
        slot: SkillSlot.Movement,
        reason: SkillRejection.OutOfRange,
    }]);
});

test('queued emojis keep the last request per player and apply only for living players', () => {
    const room = {
        id: 'room',
        participants: () => [],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [],
    } as unknown as Room;
    const world = makeWorld(mapFromRows(['#####', '#...#', '#...#', '#####']), [
        makePlayer(3, 1, 1),
        makePlayer(1, 2, 1),
        makePlayer(2, 3, 1, { alive: false }),
        makePlayer(4, 1, 2),
    ]);
    const session = new GameSession({
        room,
        world,
        matchId: 'match',
        mode: RoomMode.Match,
        roster: [],
        violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });

    session.queueEmoji({ playerId: 3, emojiId: 3 });
    session.queueEmoji({ playerId: 1, emojiId: 1 });
    session.queueEmoji({ playerId: 3, emojiId: 4 });
    session.queueEmoji({ playerId: 2, emojiId: 2 });

    assert.equal(world.players.find((player) => player.playerId === 3)?.emoji, null);
    session.step();

    const expiresAtTick = world.tick + msToTicks(EMOJI_DISPLAY_MS, world.simulationHz);
    assert.deepEqual(world.players.map((player) => [player.playerId, player.emoji]), [
        [3, { emojiId: 4, expiresAtTick }],
        [1, { emojiId: 1, expiresAtTick }],
        [2, null],
        [4, null],
    ]);

    for (let i = 0; i < msToTicks(EMOJI_DISPLAY_MS, world.simulationHz) - 1; i++) session.step();
    assert.equal(world.players.find((player) => player.playerId === 1)?.emoji?.emojiId, 1);
    session.step();
    assert.equal(world.players.find((player) => player.playerId === 1)?.emoji, null);
});

test('publish 사이의 timeline tile 변경을 delta와 replay에 모두 한 번만 담는다', () => {
    const sent: ArrayBuffer[] = [];
    const replayFrames: ArrayBuffer[] = [];
    const recorder: ReplayRecorder = {
        begin: () => undefined,
        writeFrame: (_tick, bytes) => replayFrames.push(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer),
        writeVisibility: () => undefined,
        writeEvent: () => undefined,
        finish: async () => null,
        abort: () => undefined,
    };
    const room = {
        id: 'room',
        participants: () => [],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [{
            playerId: 1,
            access: 'unfiltered' as const,
            connection: { bufferedBytes: () => 0, sendBinary: (payload: ArrayBuffer) => sent.push(payload) },
        }],
    } as unknown as Room;
    const world = makeWorld(mapFromRows(['#####', '#...#', '#...#', '#####']), [
        makePlayer(1, 1, 1), makePlayer(2, 2, 1), makePlayer(3, 3, 1),
    ]);
    world.map.timeline = {
        2: [[1, 1, TilePhysics.Wall]],
        3: [[2, 1, TilePhysics.Wall]],
    };
    const session = new GameSession({
        room, world, matchId: 'match', mode: RoomMode.Match, roster: [], recorder,
        violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });

    session.publish(session.step()!); // tick 1 full snapshot
    sent.length = 0;
    const second = session.step()!;
    session.step()!;
    const fourth = session.step()!;
    assert.deepEqual(second.world.tileChanges, [], '다음 tick은 simulation의 이번-tick 배열을 정상적으로 비운다');
    session.publish(fourth);

    const delta = decodeSnapshot(sent[0]!);
    assert.deepEqual(delta.tileChanges, [
        { x: 1, y: 1, physics: TilePhysics.Wall },
        { x: 2, y: 1, physics: TilePhysics.Wall },
    ]);
    assert.deepEqual(decodeSnapshot(replayFrames.at(-1)!).tileChanges, delta.tileChanges, '리플레이도 publish 프레임을 기록한다');

    session.publish(session.step()!);
    assert.equal(decodeSnapshot(sent.at(-1)!).tileChanges, undefined, 'publish 뒤에는 같은 변경을 다시 보내지 않는다');
});

test('full 및 delta 뷰어가 섞여도 delta가 누적 타일 변경을 잃지 않는다', () => {
    const fullSent: ArrayBuffer[] = [];
    const deltaSent: ArrayBuffer[] = [];
    const room = {
        id: 'room',
        participants: () => [],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [
            { playerId: 1, access: 'unfiltered' as const, connection: { bufferedBytes: () => 0, sendBinary: (payload: ArrayBuffer) => fullSent.push(payload) } },
            { playerId: 2, access: 'unfiltered' as const, connection: { bufferedBytes: () => 0, sendBinary: (payload: ArrayBuffer) => deltaSent.push(payload) } },
        ],
    } as unknown as Room;
    const world = makeWorld(mapFromRows(['#####', '#...#', '#...#', '#####']), [
        makePlayer(1, 1, 1), makePlayer(2, 2, 1), makePlayer(3, 3, 1),
    ]);
    world.map.timeline = { 2: [[1, 1, TilePhysics.Wall]], 3: [[2, 1, TilePhysics.Wall]] };
    const session = new GameSession({
        room, world, matchId: 'match', mode: RoomMode.Match, roster: [], violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' }, onFinished: () => undefined,
    });

    session.publish(session.step()!); // both initial full
    fullSent.length = 0;
    deltaSent.length = 0;
    session.requestFullSnapshot(1);
    session.step()!;
    session.step()!;
    session.publish(session.step()!);

    const full = decodeSnapshot(fullSent[0]!);
    const delta = decodeSnapshot(deltaSent[0]!);
    assert.ok(full.map, '재접속 뷰어는 전체 맵을 받는다');
    assert.equal(full.tileChanges, undefined, 'full snapshot은 누적 delta가 필요 없다');
    assert.deepEqual(delta.tileChanges, [
        { x: 1, y: 1, physics: TilePhysics.Wall },
        { x: 2, y: 1, physics: TilePhysics.Wall },
    ]);
});

test('훈련장은 혼자 있어도 첫 tick에 끝나지 않는다', () => {
    // `isFinished`는 생존자가 2명 이하면 참이다. 훈련장은 혼자 들어가는 방이라 그 규칙을 그대로
    // 두면 시작하자마자 끝난다. 결과도 내보내면 안 된다 — 봇 잡은 기록이 전적에 남을 자리가 없다.
    const finished: string[] = [];
    const room = {
        id: 'room',
        participants: () => [{ playerId: 1, userId: 1, nickname: 'P1', colorIndex: 0, guest: false }],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => { finished.push('finished'); return true; },
        snapshotTargets: () => [],
    } as unknown as Room;
    const world = makeWorld(mapFromRows([
        '######',
        '#....#',
        '######',
    ]), [makePlayer(1, 1, 1)]);

    const session = new GameSession({
        room,
        world,
        matchId: 'match',
        mode: RoomMode.Training,
        roster: [],
        violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => finished.push('result'),
    });

    for (let i = 0; i < 10; i += 1) assert.notEqual(session.step(), null, `tick ${i}에서 세션이 멈췄다`);
    assert.deepEqual(finished, [], '훈련장이 스스로 끝났다');
});

test('방이 이미 끝났으면 늦게 끝난 세션이 결과를 다시 제출하지 않는다', async () => {
    let results = 0;
    let aborted = '';
    const room = {
        id: 'room',
        participants: () => [1, 2].map((playerId) => ({
            playerId, userId: playerId, nickname: `P${playerId}`, colorIndex: playerId - 1, guest: false,
        })),
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => false,
        snapshotTargets: () => [],
    } as unknown as Room;
    const recorder = {
        begin: () => undefined,
        writeFrame: () => undefined,
        writeVisibility: () => undefined,
        writeEvent: () => undefined,
        finish: async () => null,
        abort: (reason: string) => { aborted = reason; },
    } satisfies ReplayRecorder;
    const world = makeWorld(mapFromRows(['#####', '#...#', '#####']), [makePlayer(1, 1, 1), makePlayer(2, 2, 1)]);
    const session = new GameSession({
        room, world, matchId: 'issued-match', mode: RoomMode.Match, roster: [], recorder,
        violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => { results += 1; },
    });

    session.step();
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(results, 0);
    assert.equal(aborted, 'room-already-finished');
    assert.equal(session.step(), null);
});

test('종료 콜백이 실패한 경기만 정리하고 같은 프로세스의 다른 세션은 계속 진행한다', async () => {
    const signals: ViolationSignal[] = [];
    let closed = 0;
    let replayAbortReason = '';
    const failedRoom = {
        id: 'failed-room',
        participants: () => [{ playerId: 1, userId: 1, nickname: 'P1', colorIndex: 0, guest: false }],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => { throw new Error('room finish failed'); },
        snapshotTargets: () => [],
        close: () => { closed += 1; },
    } as unknown as Room;
    const recorder = {
        begin: () => undefined,
        writeFrame: () => undefined,
        writeVisibility: () => undefined,
        writeEvent: () => undefined,
        finish: async () => null,
        abort: (reason: string) => { replayAbortReason = reason; },
    } satisfies ReplayRecorder;
    const failedWorld = makeWorld(
        mapFromRows(['####', '#..#', '####']),
        [makePlayer(1, 1, 1, { alive: false })],
    );
    const failedSession = new GameSession({
        room: failedRoom,
        world: failedWorld,
        matchId: 'failed-match',
        mode: RoomMode.Match,
        roster: [],
        recorder,
        violationSink: (signal) => { signals.push(signal); },
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => assert.fail('invalid match must not publish a result'),
    });

    const healthyRoom = {
        id: 'healthy-room',
        participants: () => [],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [],
    } as unknown as Room;
    const healthyWorld = makeWorld(
        mapFromRows(['#####', '#...#', '#####']),
        [makePlayer(1, 1, 1), makePlayer(2, 2, 1), makePlayer(3, 3, 1)],
    );
    const healthySession = new GameSession({
        room: healthyRoom,
        world: healthyWorld,
        matchId: 'healthy-match',
        mode: RoomMode.Match,
        roster: [],
        violationSink: () => undefined,
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });

    assert.doesNotThrow(() => failedSession.step());
    await new Promise((resolve) => setImmediate(resolve));

    assert.equal(closed, 1);
    assert.equal(replayAbortReason, 'session-finish-failed');
    assert.deepEqual(signals, [{
        kind: ViolationKind.BadState,
        userId: 'room:failed-room',
        roomId: 'failed-room',
        tick: 1,
        severity: 'high',
        ruleVersion: 1,
        detail: {
            kind: 'internal-exception',
            phase: 'finish',
            matchId: 'failed-match',
            error: 'Error',
        },
    }]);
    assert.notEqual(healthySession.step(), null);
    assert.equal(healthyWorld.tick, 1);
});

test('훈련장 맵은 자기장이 닫히지 않는다', () => {
    // barrierSpeed 0이면 inset이 0으로 고정돼 자기장 사각형이 맵 전체가 된다.
    // 시뮬레이션을 고치지 않고 데이터만으로 끄는 것이 요점이다.
    const world = makeWorld(mapFromRows([
        '######',
        '#....#',
        '#....#',
        '######',
    ], { barrierSpeed: 0 }), [makePlayer(1, 1, 1), makePlayer(2, 3, 2)]);
    const before = { x: world.players[0]!.x, y: world.players[0]!.y };

    for (let i = 0; i < 300; i += 1) stepWorld(world, []);

    assert.equal(world.storm!.x, 0);
    assert.equal(world.storm!.width, world.map.cols * world.map.tileSize);
    assert.deepEqual(
        { x: world.players[0]!.x, y: world.players[0]!.y }, before,
        '자기장이 안 좁아지면 아무도 밀려나지 않는다',
    );
});

test('rate-limit 신호는 방 범위 playerId가 아니라 계정 id로 나간다', () => {
    // playerId는 1..8이고 방마다 다시 매겨진다. 그대로 실어 보내면 제재 소비자가 붙는 날
    // id 1..8 계정이 남의 요청 폭주로 제재된다.
    const signals: { userId: number | string; detail?: Record<string, number | string> }[] = [];
    const room = {
        id: 'room',
        participants: () => [{
            playerId: 2,
            userId: 4_242,
            nickname: 'P2',
            colorIndex: 1,
            guest: false,
        }],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [],
    } as unknown as Room;
    const world = makeWorld(mapFromRows([
        '####',
        '#..#',
        '####',
    ]), [makePlayer(2, 1, 1)]);
    const session = new GameSession({
        room,
        world,
        matchId: 'match',
        mode: RoomMode.Match,
        roster: [],
        violationSink: (signal) => { signals.push(signal); },
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });

    // 큐 상한을 넘길 때까지 밀어 넣는다. 상한 이후의 요청이 신호를 낸다.
    for (let i = 0; i < NETWORK.MAX_JSON_COMMANDS_PER_SEC + 1; i += 1) {
        session.queueSkill({ playerId: 2, slot: SkillSlot.Movement });
    }

    assert.equal(signals.length, 1);
    assert.equal(signals[0]?.userId, 4_242);
    // playerId도 버리지 않는다 — 리플레이와 신고가 가리키는 값이다.
    assert.equal(signals[0]?.detail?.playerId, 2);
});

test('명단에 없는 world 액터의 신호는 버려지지 않고 방 범위로 남는다', () => {
    // 훈련 표적은 계정이 없다. 신호를 버리면 표적을 흉내 낸 폭주가 아무 기록도 남기지 않는다.
    const signals: { userId: number | string }[] = [];
    const room = {
        id: 'room-7',
        participants: () => [],
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: () => true,
        snapshotTargets: () => [],
    } as unknown as Room;
    const world = makeWorld(mapFromRows(['####', '#..#', '####']), [makePlayer(5, 1, 1)]);
    const session = new GameSession({
        room,
        world,
        matchId: 'match',
        mode: RoomMode.Training,
        roster: [],
        violationSink: (signal) => { signals.push(signal); },
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });

    // 이모지는 플레이어별 마지막 요청만 남으므로 같은 id를 반복하면 상한에 닿지 않는다.
    // 서로 다른 id로 자리를 채운 뒤에 5번을 넣어야 거부된다.
    for (let i = 0; i < NETWORK.MAX_JSON_COMMANDS_PER_SEC; i += 1) {
        session.queueEmoji({ playerId: 100 + i, emojiId: 1 });
    }
    session.queueEmoji({ playerId: 5, emojiId: 1 });

    assert.equal(signals[0]?.userId, 'room:room-7#5');
});

function threePlayerSession(options: { buffered?: () => number; recorder?: ReplayRecorder } = {}) {
    let playing = true;
    const sent: ArrayBuffer[] = [];
    const finished: number[][] = [];
    const roster = [1, 2, 3].map((playerId) => ({ playerId, nickname: `P${playerId}` }));
    const room = {
        id: 'room',
        participants: () => [1, 2, 3].map((playerId) => ({ playerId, userId: playerId, nickname: `P${playerId}`, guest: false, colorIndex: playerId - 1 })),
        resolvedInputs: () => [],
        sendSkillRejected: () => undefined,
        markEliminated: () => true,
        broadcastTagged: () => undefined,
        broadcastBlinked: () => undefined,
        broadcastSkillArea: () => undefined,
        finishGame: (winners: number[]) => { playing = false; finished.push([...winners]); return true; },
        snapshotTargets: () => playing ? [{
            playerId: 1,
            access: 'filtered' as const,
            connection: { bufferedBytes: options.buffered ?? (() => 0), sendBinary: (payload: ArrayBuffer) => sent.push(payload) },
        }] : [],
    } as unknown as Room;
    const world = makeWorld(mapFromRows([
        '############', '#..........#', '#..........#', '#..........#', '############',
    ]), [makePlayer(1, 1, 1, { isTagger: true }), makePlayer(2, 5, 1), makePlayer(3, 9, 3)]);
    const session = new GameSession({
        room, world, roster, matchId: 'match', mode: RoomMode.Match, violationSink: () => undefined,
        ...(options.recorder === undefined ? {} : { recorder: options.recorder }),
        meta: { serverId: 'game', buildId: 'test', mapId: 'test', mapBundleHash: 'hash' },
        onFinished: () => undefined,
    });
    return { session, sent, finished, world };
}

test('밀린 연결의 full 스냅샷 요청은 실제로 보낼 때까지 남는다', () => {
    let buffered = NETWORK.SOCKET_BUFFER_SOFT_LIMIT_BYTES;
    const { session, sent } = threePlayerSession({ buffered: () => buffered });
    for (let i = 0; i < 4; i += 1) session.publish(session.step()!);
    assert.equal(sent.length, 0);
    buffered = 0;
    session.publish(session.step()!);
    const first = decodeSnapshot(sent[0]!);
    assert.equal(first.full, true);
    assert.ok(first.map);
    assert.ok(first.roster);
});

test('경기를 끝낸 마지막 프레임은 방이 PLAYING일 때 한 번만 보내고 기록한다', () => {
    for (const path of ['step', 'disconnect'] as const) {
        const written: number[] = [];
        const { session, sent, finished, world } = threePlayerSession({ recorder: {
            begin: () => undefined, writeFrame: (tick) => { written.push(tick); }, writeVisibility: () => undefined,
            writeEvent: () => undefined, finish: async () => null, abort: () => undefined,
        } });
        const before = session.step()!;
        session.publish(before);
        sent.length = 0;
        written.length = 0;
        if (path === 'step') {
            world.players[2]!.alive = false;
            const frame = session.step()!;
            session.publish(frame);
        } else {
            session.eliminateDisconnected(3);
        }
        assert.equal(finished.length, 1, path);
        assert.equal(sent.length, 1, path);
        assert.equal(written.length, 1, path);
    }
});

test('시작부터 여럿이 없으면 한꺼번에 탈락시켜 빈자리가 승리자가 되지 않는다', () => {
    const { session, finished } = threePlayerSession();
    session.eliminateDisconnected(2, 3);
    assert.deepEqual(finished, [[1]]);
});
