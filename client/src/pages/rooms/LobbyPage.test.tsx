// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
    navigate: vi.fn(), resumeRoom: vi.fn(), connect: vi.fn(), disconnect: vi.fn(), t: (key: string) => key,
    session: {} as Record<string, unknown>,
}));
vi.mock('react-router-dom', () => ({ useNavigate: () => mocks.navigate, useParams: () => ({ roomId: 'r1' }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: mocks.t }) }));
vi.mock('../../game/useGameSession.ts', () => ({ useGameSession: () => mocks.session }));
vi.mock('../../game/GameSession.ts', () => ({ gameSession: {
    getSnapshot: () => mocks.session, send: vi.fn(), connect: mocks.connect, disconnect: mocks.disconnect,
} }));
vi.mock('../../api/rooms.ts', () => ({ resumeRoom: mocks.resumeRoom }));
vi.mock('../../game/mapBundle.ts', () => ({ verifiedMapBundle: vi.fn(async () => ({ maps: {} })) }));
vi.mock('../../game/hud/touch/useTouchControls.ts', () => ({ useTouchControlsVisible: () => false }));
vi.mock('../../theme/skillIcons.ts', () => ({ useSkillIcons: () => ({}) }));
vi.mock('../../stores/useSettingsStore.ts', () => ({ useSettingsStore: (select: (state: { theme: number }) => unknown) => select({ theme: 0 }) }));
vi.mock('../../components/layout/PageLayout.tsx', () => ({ PageLayout: ({ children }: { children: React.ReactNode }) => <main>{children}</main> }));
vi.mock('../../components/common/RoundBox.tsx', () => ({ RoundBox: () => null }));
vi.mock('../../components/common/RoundButton.tsx', () => ({ RoundButton: () => null }));
vi.mock('../../components/common/Icon.tsx', () => ({ Icon: () => null }));
vi.mock('../../components/match/LobbyPlayerCard.tsx', () => ({ LobbyPlayerCard: () => null }));
import { LobbyPage } from './LobbyPage.tsx';

describe('lobby connection state', () => {
    let root: Root;
    let container: HTMLDivElement;
    const render = (patch: Record<string, unknown>) => {
        mocks.session = { ...mocks.session, ...patch };
        return act(async () => root.render(<LobbyPage />));
    };
    beforeEach(async () => {
        vi.clearAllMocks(); vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        mocks.session = {
            status: 'connected', roomId: 'r1', roomCode: '1234', selfId: 1, role: 'player', roomState: 'waiting',
            errorCode: null, errorEventId: 0, mapBundleHash: null, gameHttpOrigin: null, starting: null, lobbyReceivedAt: 0, isPrivate: true,
            lobby: { roomName: 'room', mapId: 'm', locked: false, capacity: 8, startLockMs: 0, hostId: 1, players: [] },
        };
        container = document.createElement('div'); document.body.append(container); root = createRoot(container);
        await render({});
    });
    afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

    it('says it is reconnecting while the session retries', async () => {
        await render({ status: 'reconnecting' });
        expect(container.querySelector('.lobby-footer-status')!.textContent).toBe('lobby.reconnecting');
    });

    it('offers a retry and a way back once the connection is given up', async () => {
        await render({ status: 'disconnected' });
        const dialog = container.querySelector('[role=alertdialog]')!;
        expect(dialog.textContent).toContain('game.connectionLost');
        const [back, retry] = [...dialog.querySelectorAll('button')];
        const grant = { roomId: 'r1' };
        mocks.resumeRoom.mockResolvedValue(grant);
        mocks.connect.mockResolvedValue(undefined);
        await act(async () => retry!.click());
        expect(mocks.connect).toHaveBeenCalledWith(grant, { isPrivate: true });
        await act(async () => back!.click());
        expect(mocks.navigate).toHaveBeenCalledWith('/rooms', { replace: true });
    });

    it('leaves a kick to the room-list redirect', async () => {
        await render({ status: 'disconnected', errorCode: 'KICKED' });
        expect(container.querySelector('[role=alertdialog]')).toBeNull();
        expect(mocks.navigate).toHaveBeenCalledWith('/rooms', { replace: true, state: { message: 'lobby.youWereKicked' } });
    });
});
