// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { readTouchDirection } from '../../touchInput.ts';
import { MoveJoystick } from './MoveJoystick.tsx';

describe('move joystick', () => {
    afterEach(() => vi.unstubAllGlobals());

    it('drops the held direction when it unmounts under the finger', async () => {
        vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
        HTMLElement.prototype.setPointerCapture = () => undefined;
        const container = document.createElement('div');
        document.body.append(container);
        const root = createRoot(container);
        await act(async () => root.render(<MoveJoystick theme={0} size={200} label="move" />));
        const down = new MouseEvent('pointerdown', { bubbles: true, clientX: 90, clientY: 0 });
        Object.defineProperty(down, 'pointerId', { value: 1 });
        await act(async () => container.firstElementChild!.dispatchEvent(down));
        expect(readTouchDirection().right).toBe(true);
        await act(async () => root.unmount());
        expect(readTouchDirection()).toEqual({ left: false, right: false, up: false, down: false });
        container.remove();
    });
});
