import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

// Mock @jitsi/robotjs - factory must be self-contained (hoisted)
vi.mock('@jitsi/robotjs', () => {
  const mock = {
    moveMouse: vi.fn(),
    mouseClick: vi.fn(),
    mouseToggle: vi.fn(),
    dragMouse: vi.fn(),
    typeString: vi.fn(),
    keyTap: vi.fn(),
    scrollMouse: vi.fn(),
    getMousePos: vi.fn(() => ({ x: 0, y: 0 })),
  };
  return { default: mock, ...mock };
});

// Mock child_process for Swift calls
vi.mock('node:child_process', () => ({
  execFile: vi.fn((_cmd: string, _args: string[], _opts: unknown, callback: Function) => {
    if (typeof _opts === 'function') {
      (_opts as Function)(null, { stdout: '', stderr: '' });
    } else if (typeof callback === 'function') {
      callback(null, { stdout: '', stderr: '' });
    }
    return undefined as never;
  }),
  // Linux types text through xdotool, fed via stdin
  spawn: vi.fn(),
}));

// macOS mouse and arrow keys go to the long-running Swift helper; its own tests are in mac-helper.test.ts
vi.mock('../src/modules/mac-helper.js', () => ({
  macHelper: { send: vi.fn(async () => {}) },
}));

// Windows puts the cursor with the long-running C# helper; its own tests are in win-helper.test.ts
vi.mock('../src/modules/win-helper.js', () => ({
  winHelper: { isIdle: vi.fn(() => true), wake: vi.fn(), request: vi.fn(async () => 'moved') },
}));

import robot from '@jitsi/robotjs';
import { execFile, spawn } from 'node:child_process';
import { InputController } from '../src/modules/input-controller.js';
import { macHelper } from '../src/modules/mac-helper.js';
import { winHelper } from '../src/modules/win-helper.js';
import { stubLinux } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);
const mockSpawn = vi.mocked(spawn);
const mockSend = vi.mocked(macHelper.send);
const mockWinRequest = vi.mocked(winHelper.request);
const mockWinIdle = vi.mocked(winHelper.isIdle);

/** Fake process started via spawn: records its stdin and ends with the given outcome */
function mockSpawnOutcome(outcome: { code?: number; stderr?: string; error?: Error } = {}) {
  const stdin = { on: vi.fn(), end: vi.fn() };
  mockSpawn.mockImplementation((() => {
    const child = Object.assign(new EventEmitter(), { stdin, stderr: new EventEmitter() });
    queueMicrotask(() => {
      if (outcome.error) {
        child.emit('error', outcome.error);
        return;
      }
      if (outcome.stderr) child.stderr.emit('data', Buffer.from(outcome.stderr));
      child.emit('close', outcome.code ?? 0, null);
    });
    return child;
  }) as never);
  return stdin;
}

describe('InputController', () => {
  let controller: InputController;

  beforeEach(() => {
    vi.clearAllMocks();
    controller = new InputController();
  });

  describe('click (macOS - Swift/CGEvent)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should send a left click to the macOS event helper', async () => {
      await controller.click({ coordinate: [100, 200] });

      expect(mockSend).toHaveBeenCalledWith('click 100 200 left 1', expect.any(Number));
      expect(robot.mouseClick).not.toHaveBeenCalled();
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should handle right-click', async () => {
      await controller.click({ coordinate: [50, 75], button: 'right' });

      expect(mockSend).toHaveBeenCalledWith('click 50 75 right 1', expect.any(Number));
    });

    it('should handle double-click', async () => {
      await controller.click({ coordinate: [300, 400], doubleClick: true });

      expect(mockSend).toHaveBeenCalledWith('click 300 400 left 2', expect.any(Number));
    });

    it('should report a failure of the event helper', async () => {
      mockSend.mockRejectedValueOnce(new Error('CoDriver: the macOS event helper ended (SIGKILL)'));

      await expect(controller.click({ coordinate: [1, 2] })).rejects.toThrow('event helper ended');
    });
  });

  // robotjs's typed characters take the session's modifier state, which a combination such as
  // cmd+n leaves at Command, so they arrived as Command shortcuts and nothing was typed; it also
  // cut characters beyond U+FFFF to 16 bits (measured on macOS 27.2). The helper types with
  // explicit flags and whole characters. The text goes base64 encoded, the helper reads words.
  describe('type (macOS - helper)', () => {
    const base64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should type text with the helper, not with robotjs', async () => {
      await controller.type({ text: 'Grüße 🎉 AppData' });

      expect(mockSend).toHaveBeenCalledWith(`type ${base64('Grüße 🎉 AppData')} 0`, expect.any(Number));
      expect(robot.typeString).not.toHaveBeenCalled();
    });

    it('should have the helper pause between characters when typing slowly', async () => {
      await controller.type({ text: 'Hi', slowly: true });

      expect(mockSend).toHaveBeenCalledWith(`type ${base64('Hi')} 50`, expect.any(Number));
      expect(robot.typeString).not.toHaveBeenCalled();
    });

    it('should give the helper time for every character', async () => {
      await controller.type({ text: 'x'.repeat(1000), slowly: true });

      // Twice the pauses, as on Windows: a late timer must not end the helper midway
      expect(mockSend.mock.calls[0]![1]).toBeGreaterThanOrEqual(2 * 1000 * 50);
    });

    it('should send nothing for an empty text', async () => {
      await controller.type({ text: '' });

      expect(mockSend).not.toHaveBeenCalled();
      expect(robot.typeString).not.toHaveBeenCalled();
    });

    // The helper may have typed part of the text: robotjs would type all of it again
    it('should report a failure of the helper without typing again with robotjs', async () => {
      mockSend.mockRejectedValueOnce(new Error('CoDriver: typed 3 of 7 characters'));

      await expect(controller.type({ text: 'AppData' })).rejects.toThrow('typed 3 of 7 characters');
      expect(robot.typeString).not.toHaveBeenCalled();
    });
  });

  // robotjs's typeString sends key-downs only on Windows, so every character after the first came
  // as an auto-repeat (measured on Windows 11), and a program that ignores repeated keys took
  // "AppData" as "ApData" (AutoCAD MEP). The helper presses and releases each character.
  describe('type (Windows - helper)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
      mockWinRequest.mockResolvedValue('typed');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should type text with the helper, not with robotjs', async () => {
      await controller.type({ text: 'AppData' });

      expect(mockWinRequest).toHaveBeenCalledWith('type', ['AppData', '0'], expect.any(Number));
      expect(robot.typeString).not.toHaveBeenCalled();
    });

    it('should have the helper pause between characters when typing slowly', async () => {
      await controller.type({ text: 'Hi', slowly: true });

      expect(mockWinRequest).toHaveBeenCalledWith('type', ['Hi', '50'], expect.any(Number));
      expect(robot.typeString).not.toHaveBeenCalled();
    });

    it('should give the helper time for every character', async () => {
      await controller.type({ text: 'x'.repeat(1000), slowly: true });

      expect(mockWinRequest.mock.calls[0]![2]).toBeGreaterThan(1000 * 50);
    });

    // The helper may have typed part of the text: robotjs would type all of it again
    it('should report a failure of the helper without typing again with robotjs', async () => {
      mockWinRequest.mockRejectedValue(
        new Error('CoDriver: typed 3 of 7 characters, then SendInput failed with Windows error 5'),
      );

      await expect(controller.type({ text: 'AppData' })).rejects.toThrow('typed 3 of 7 characters');
      expect(robot.typeString).not.toHaveBeenCalled();
    });
  });

  describe('key', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should press a single key', async () => {
      await controller.key({ key: 'enter' });

      expect(robot.keyTap).toHaveBeenCalledWith('enter');
    });

    it('should handle ctrl+c combination', async () => {
      await controller.key({ key: 'ctrl+c' });

      expect(robot.keyTap).toHaveBeenCalledWith('c', ['control']);
    });

    it('should handle ctrl+shift+s combination', async () => {
      await controller.key({ key: 'ctrl+shift+s' });

      expect(robot.keyTap).toHaveBeenCalledWith('s', ['control', 'shift']);
    });

    it('should handle cmd+a on macOS', async () => {
      await controller.key({ key: 'cmd+a' });

      expect(robot.keyTap).toHaveBeenCalledWith('a', ['command']);
    });

    it('should handle repeat', async () => {
      await controller.key({ key: 'tab', repeat: 3 });

      expect(robot.keyTap).toHaveBeenCalledTimes(3);
    });

    it('should handle function keys', async () => {
      await controller.key({ key: 'f5' });

      expect(robot.keyTap).toHaveBeenCalledWith('f5');
    });

    it('should handle escape alias', async () => {
      await controller.key({ key: 'esc' });

      expect(robot.keyTap).toHaveBeenCalledWith('escape');
    });

    it('should treat super as the Super/Windows modifier', async () => {
      await controller.key({ key: 'super+v' });

      expect(robot.keyTap).toHaveBeenCalledWith('v', ['command']);
    });

    it('should press the plus key by name', async () => {
      await controller.key({ key: 'ctrl+plus' });

      expect(robot.keyTap).toHaveBeenCalledWith('+', ['control']);
    });

    it('should pass on key names robotjs knows natively', async () => {
      await controller.key({ key: 'audio_mute' });

      expect(robot.keyTap).toHaveBeenCalledWith('audio_mute');
    });

    it('should reject an unknown key name without pressing anything', async () => {
      await expect(controller.key({ key: 'hyper+v' })).rejects.toThrow('Unknown key "hyper" in "hyper+v"');

      expect(robot.keyTap).not.toHaveBeenCalled();
    });

    it('should reject an empty part of a combination', async () => {
      await expect(controller.key({ key: 'ctrl++' })).rejects.toThrow('Empty key in "ctrl++"');

      expect(robot.keyTap).not.toHaveBeenCalled();
    });

    it('should reject more than one non-modifier key', async () => {
      await expect(controller.key({ key: 'a+b' })).rejects.toThrow('more than one non-modifier key');

      expect(robot.keyTap).not.toHaveBeenCalled();
    });

    it('should press arrow keys via robotjs outside macOS', async () => {
      await controller.key({ key: 'ctrl+left' });

      expect(robot.keyTap).toHaveBeenCalledWith('left', ['control']);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  // Windows cloaks the windows of the desktop left behind only when the switch animation ends,
  // 0.5 to 1.0 s after ctrl+win+right (measured on Win-Dev); a ref click before that would pass the
  // frame check and land on the next desktop, so the key press waits for the end of the switch.
  // Windows 11 names the current desktop in the registry, and that value changed within 40 ms after
  // the last window was cloaked in every measured switch, also when leaving a desktop with no window
  // of its own; where the registry does not say, one of the windows on screen before has to cloak
  describe('key (Windows - virtual desktop switch)', () => {
    const IDS = ['A'.repeat(32), 'B'.repeat(32), 'C'.repeat(32), 'D'.repeat(32), 'E'.repeat(32)];
    /** The helper's answer to beforeswitch: the current position and the desktops' IDs in order */
    const desktop = (index: number, count = 4) => `desktop ${index} ${IDS.slice(0, count).join(',')}`;

    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
      mockWinRequest.mockImplementation(async (command: string) =>
        (command === 'beforeswitch' ? desktop(1) : 'switched 812'));
    });

    afterEach(() => {
      vi.unstubAllGlobals();
      vi.useRealTimers();
    });

    it.each([
      ['ctrl+win+right', 2, 'desktop 3 of 4'],
      ['win+ctrl+left', 0, 'desktop 1 of 4'],
      ['ctrl+super+right', 2, 'desktop 3 of 4'],
    ])('should wait after %s until Windows names the next desktop as the current one', async (key, target, now) => {
      const note = await controller.key({ key });

      expect(mockWinRequest).toHaveBeenCalledTimes(2);
      expect(mockWinRequest).toHaveBeenNthCalledWith(1, 'beforeswitch');
      expect(mockWinRequest).toHaveBeenNthCalledWith(2, 'awaitdesktop', ['2000', IDS[target]], expect.any(Number));
      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      const tap = vi.mocked(robot.keyTap).mock.invocationCallOrder[0]!;
      expect(mockWinRequest.mock.invocationCallOrder[0]!).toBeLessThan(tap);
      expect(tap).toBeLessThan(mockWinRequest.mock.invocationCallOrder[1]!);
      expect(note).toBe(`Waited 0.8 s until the desktop switch was complete; now on ${now}.`);
    });

    it('should give the helper longer than the wait itself', async () => {
      await controller.key({ key: 'ctrl+win+right' });

      expect(mockWinRequest.mock.calls[1]![2]).toBeGreaterThan(2000);
    });

    // Windows queues the presses (measured: two from the first desktop landed on the third, the
    // second switch ending 1.6 s after the first), so the wait is for the last desktop, 2 s per switch
    it('should wait for the desktop the last press goes to', async () => {
      mockWinRequest.mockImplementation(async (command: string) =>
        (command === 'beforeswitch' ? desktop(0) : 'switched 2104'));

      const note = await controller.key({ key: 'ctrl+win+right', repeat: 2 });

      expect(robot.keyTap).toHaveBeenCalledTimes(2);
      expect(mockWinRequest).toHaveBeenNthCalledWith(2, 'awaitdesktop', ['4000', IDS[2]], expect.any(Number));
      expect(vi.mocked(robot.keyTap).mock.invocationCallOrder[1]!).toBeLessThan(mockWinRequest.mock.invocationCallOrder[1]!);
      expect(note).toBe('Waited 2.1 s until the 2 desktop switches were complete; now on desktop 3 of 4.');
    });

    // A fixed helper timeout would end the helper in the middle of a long queued wait
    it('should give the helper longer than a wait for several switches', async () => {
      mockWinRequest.mockImplementation(async (command: string) =>
        (command === 'beforeswitch' ? desktop(0) : 'switched 3300'));

      await controller.key({ key: 'ctrl+win+right', repeat: 3 });

      expect(mockWinRequest.mock.calls[1]![1]).toEqual(['6000', IDS[3]]);
      expect(mockWinRequest.mock.calls[1]![2]).toBeGreaterThan(6000);
    });

    // A press with no desktop in its direction switches nothing (measured: no preview, no change)
    it('should wait only for the switches there are desktops for', async () => {
      mockWinRequest.mockImplementation(async (command: string) =>
        (command === 'beforeswitch' ? desktop(2) : 'switched 790'));

      const note = await controller.key({ key: 'ctrl+win+right', repeat: 3 });

      expect(robot.keyTap).toHaveBeenCalledTimes(3);
      expect(mockWinRequest).toHaveBeenNthCalledWith(2, 'awaitdesktop', ['2000', IDS[3]], expect.any(Number));
      expect(note).toBe('Waited 0.8 s until the desktop switch was complete; now on desktop 4 of 4. ' +
        'The other 2 presses had no desktop to go to.');
    });

    it.each([
      ['ctrl+win+right', desktop(3), 'There is no desktop to the right of this one (desktop 4 of 4); nothing switched.'],
      ['ctrl+win+left', desktop(0), 'There is no desktop to the left of this one (desktop 1 of 4); nothing switched.'],
      ['ctrl+win+left', desktop(0, 1), 'There is no desktop to the left of this one (desktop 1 of 1); nothing switched.'],
    ])('should press %s but not wait where there is no desktop in that direction', async (key, before, note) => {
      mockWinRequest.mockImplementation(async () => before);

      expect(await controller.key({ key })).toBe(note);
      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      expect(mockWinRequest).toHaveBeenCalledTimes(1);
    });

    // A program that claims ctrl+win for itself turns the press into win+arrow, which switches nothing.
    // The helper names the position and count Windows has at the end: a desktop added or removed
    // during the wait changes both
    it('should say which desktop Windows names when the switch did not end in time', async () => {
      mockWinRequest.mockImplementation(async (command: string) =>
        (command === 'beforeswitch' ? desktop(1) : 'timeout 1 5'));

      const note = await controller.key({ key: 'ctrl+win+right' });

      expect(note).toBe('The desktop switch to desktop 3 of 4 did not end within 2 s: Windows names desktop 2 of 5 ' +
        'as the current one. Take a screenshot before pressing again.');
    });

    it('should say so when the registry stopped naming the current desktop during the wait', async () => {
      mockWinRequest.mockImplementation(async (command: string) =>
        (command === 'beforeswitch' ? desktop(1) : 'timeout -1 4'));

      const note = await controller.key({ key: 'ctrl+win+right' });

      expect(note).toContain('did not end within 2 s: Windows names none of its desktops as the current one');
      expect(note).toContain('Take a screenshot before pressing again.');
    });

    // The registry names the desktop before a switch still running, and Windows queues the next
    // press behind it: read while one runs, the target would be one desktop short
    describe('one switch after another', () => {
      it('should read where a switch starts only after the switch before it has ended', async () => {
        let endFirst: (answer: string) => void = () => {};
        let current = 0;
        mockWinRequest.mockImplementation(async (command: string) => {
          if (command === 'beforeswitch') return desktop(current);
          if (current === 0) {
            return new Promise<string>((resolve) => {
              endFirst = (answer) => { current = 1; resolve(answer); };
            });
          }
          current = 2;
          return 'switched 700';
        });

        const first = controller.key({ key: 'ctrl+win+right' });
        const second = controller.key({ key: 'ctrl+win+right' });
        await vi.waitFor(() => expect(mockWinRequest).toHaveBeenCalledTimes(2));
        await new Promise((resolve) => setTimeout(resolve, 20));

        expect(mockWinRequest.mock.calls.map((call) => call[0])).toEqual(['beforeswitch', 'awaitdesktop']);
        expect(robot.keyTap).toHaveBeenCalledTimes(1);

        endFirst('switched 750');

        expect(await first).toBe('Waited 0.8 s until the desktop switch was complete; now on desktop 2 of 4.');
        expect(await second).toBe('Waited 0.7 s until the desktop switch was complete; now on desktop 3 of 4.');
        expect(mockWinRequest.mock.calls.map((call) => call[1])).toEqual([
          undefined, ['2000', IDS[1]], undefined, ['2000', IDS[2]],
        ]);
      });

      // A press that could not wait may still be switching: the next switch gives it the longest wait
      it('should let a switch that could not wait end before the next one reads where it starts', async () => {
        vi.useFakeTimers();
        mockWinIdle.mockReturnValueOnce(false);

        const first = await controller.key({ key: 'ctrl+win+right' });
        const second = controller.key({ key: 'ctrl+win+right' });
        await vi.advanceTimersByTimeAsync(1990);

        expect(first).toContain('could not wait for the end of the desktop switch');
        expect(mockWinRequest).not.toHaveBeenCalled();

        await vi.advanceTimersByTimeAsync(20);
        expect(await second).toContain('now on desktop 3 of 4');
        expect(mockWinRequest).toHaveBeenNthCalledWith(1, 'beforeswitch');
      });

      it('should not hold other keys behind a desktop switch', async () => {
        mockWinRequest.mockImplementation(async (command: string) =>
          (command === 'beforeswitch' ? desktop(1) : new Promise<string>(() => {})));

        void controller.key({ key: 'ctrl+win+right' });
        await vi.waitFor(() => expect(mockWinRequest).toHaveBeenCalledTimes(2));

        expect(await controller.key({ key: 'enter' })).toBeUndefined();
        expect(robot.keyTap).toHaveBeenLastCalledWith('enter');
      });
    });

    describe('where the registry does not name the current desktop', () => {
      beforeEach(() => {
        mockWinRequest.mockImplementation(async (command: string) =>
          (command === 'beforeswitch' ? 'windows 101,202' : 'cloaked 912'));
      });

      it('should wait until a window shown before is cloaked', async () => {
        const note = await controller.key({ key: 'ctrl+win+right' });

        expect(mockWinRequest).toHaveBeenNthCalledWith(1, 'beforeswitch');
        expect(mockWinRequest).toHaveBeenNthCalledWith(2, 'awaitcloak', ['2000', '101,202'], expect.any(Number));
        expect(mockWinRequest.mock.calls[1]![2]).toBeGreaterThan(2000);
        expect(note).toBe('Waited 0.9 s until the desktop switch was complete.');
      });

      // The windows shown before the first press cloak when the first switch ends
      it('should wait once for a repeated switch, after the last press, and say it waited for the first', async () => {
        const note = await controller.key({ key: 'ctrl+win+right', repeat: 2 });

        expect(robot.keyTap).toHaveBeenCalledTimes(2);
        expect(mockWinRequest.mock.calls.map((call) => call[0])).toEqual(['beforeswitch', 'awaitcloak']);
        expect(vi.mocked(robot.keyTap).mock.invocationCallOrder[1]!).toBeLessThan(mockWinRequest.mock.invocationCallOrder[1]!);
        expect(note).toBe('Waited 0.9 s until the first desktop switch was complete; the others may still be running.');
      });

      // A desktop with no window of its own also ends here; "did not change" would invite another press
      it('should say when no window shown before was cloaked in time, and send to a screenshot', async () => {
        mockWinRequest.mockImplementation(async (command: string) =>
          (command === 'beforeswitch' ? 'windows 101,202' : 'timeout'));

        const note = await controller.key({ key: 'ctrl+win+right' });

        expect(note).toContain('No window shown before the switch was hidden within 2 s');
        expect(note).toContain('no window of its own');
        expect(note).toContain('take a screenshot before pressing again');
      });

      // The answer line keeps the space after "windows" when the list is empty
      it.each(['windows ', 'windows'])('should not wait when no window was shown before the switch (%j)', async (answer) => {
        mockWinRequest.mockImplementation(async (command: string) =>
          (command === 'beforeswitch' ? answer : 'cloaked 900'));

        const note = await controller.key({ key: 'ctrl+win+right' });

        expect(robot.keyTap).toHaveBeenCalledTimes(1);
        expect(mockWinRequest).toHaveBeenCalledTimes(1);
        expect(note).toContain('could not wait for the end of the desktop switch (no window was shown before it)');
      });
    });

    // Like the active-window lookups: the press is what was asked for, so it never waits behind a
    // long UI Automation read or a helper start; wake() starts a missing helper for the next press
    it('should press at once without waiting while the helper is busy or not started', async () => {
      mockWinIdle.mockReturnValueOnce(false);

      const note = await controller.key({ key: 'ctrl+win+right' });

      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      expect(mockWinRequest).not.toHaveBeenCalled();
      expect(winHelper.wake).toHaveBeenCalled();
      expect(note).toContain('could not wait for the end of the desktop switch (the helper was busy or not started)');
    });

    // The key press is what was asked for; the wait only adds safety
    it('should still press the keys when the state before cannot be read', async () => {
      mockWinRequest.mockRejectedValue(new Error('PowerShell could not start'));

      const note = await controller.key({ key: 'ctrl+win+right' });

      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      expect(mockWinRequest).toHaveBeenCalledTimes(1);
      expect(note).toContain('could not wait for the end of the desktop switch (PowerShell could not start)');
    });

    it.each([
      ['an answer before it cannot read', async (command: string) => (command === 'beforeswitch' ? 'desktop 1 4' : 'switched 1')],
      ['an answer after it cannot read', async (command: string) => (command === 'beforeswitch' ? desktop(1) : 'done')],
    ])('should not wait on %s', async (_, answer) => {
      mockWinRequest.mockImplementation(answer);

      const note = await controller.key({ key: 'ctrl+win+right' });

      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      expect(note).toContain('could not wait for the end of the desktop switch (unexpected answer');
    });

    it('should not fail once the keys went out when the wait fails', async () => {
      mockWinRequest.mockImplementation(async (command: string) => {
        if (command === 'beforeswitch') return desktop(1);
        throw new Error('CoDriver: the helper did not answer awaitdesktop');
      });

      const note = await controller.key({ key: 'ctrl+win+right' });

      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      expect(note).toContain('could not wait for the end of the desktop switch');
    });

    it.each(['ctrl+right', 'win+right', 'ctrl+win+d', 'ctrl+win+up'])('should not wait after %s', async (key) => {
      const note = await controller.key({ key });

      expect(mockWinRequest).not.toHaveBeenCalled();
      expect(note).toBeUndefined();
    });

    it('should not wait on macOS, where the arrow goes through the Swift helper', async () => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });

      await controller.key({ key: 'ctrl+win+right' });

      expect(mockWinRequest).not.toHaveBeenCalled();
    });
  });

  describe('key (macOS)', () => {
    // CGEventFlags: control 0x40000, shift 0x20000, command 0x100000,
    // numeric pad 0x200000, secondary fn 0x800000

    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should send arrow keys with the flags of a physical arrow key, so system shortcuts fire', async () => {
      await controller.key({ key: 'ctrl+left' });

      expect(robot.keyTap).not.toHaveBeenCalled();
      // The helper releases the modifiers itself: no release command after it
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith(`key 123 ${0x40000 | 0x200000 | 0x800000} 1`, expect.any(Number));
    });

    it('should combine several modifiers with the arrow key flags', async () => {
      await controller.key({ key: 'cmd+shift+up' });

      expect(mockSend).toHaveBeenCalledWith(`key 126 ${0x100000 | 0x20000 | 0x200000 | 0x800000} 1`, expect.any(Number));
    });

    it('should repeat an arrow key within a single command', async () => {
      await controller.key({ key: 'down', repeat: 3 });

      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith(`key 125 ${0x200000 | 0x800000} 3`, expect.any(Number));
    });

    it('should give the helper time for the largest repeat count (100 presses at 70 ms)', async () => {
      await controller.key({ key: 'right', repeat: 100 });

      expect(mockSend.mock.calls[0]![1]).toBeGreaterThanOrEqual(100 * 70);
    });

    it('should press a key without modifiers via robotjs and release nothing', async () => {
      await controller.key({ key: 'enter' });

      expect(robot.keyTap).toHaveBeenCalledWith('enter');
      expect(mockSend).not.toHaveBeenCalled();
    });

    // robotjs sets the modifiers on the key's events only and never releases them, so the session
    // kept Command after cmd+n, and every event made later without a source took it: typed
    // characters became shortcuts, clicks Command clicks (measured on macOS 27.2)
    it('should release the modifiers of a combination robotjs pressed', async () => {
      await controller.key({ key: 'ctrl+c' });

      expect(robot.keyTap).toHaveBeenCalledWith('c', ['control']);
      expect(mockSend).toHaveBeenCalledWith(`release ${0x40000}`, expect.any(Number));
      expect(vi.mocked(robot.keyTap).mock.invocationCallOrder[0]!).toBeLessThan(mockSend.mock.invocationCallOrder[0]!);
    });

    // The last modifier is pressed as the key; its own events carry the others' flags only
    it('should release the other modifiers of a combination of modifiers only', async () => {
      await controller.key({ key: 'cmd+shift' });

      expect(robot.keyTap).toHaveBeenCalledWith('shift', ['command']);
      expect(mockSend).toHaveBeenCalledWith(`release ${0x100000}`, expect.any(Number));
    });

    it('should release the modifiers once, after the last repeat', async () => {
      await controller.key({ key: 'cmd+shift+z', repeat: 3 });

      expect(robot.keyTap).toHaveBeenCalledTimes(3);
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(mockSend).toHaveBeenCalledWith(`release ${0x100000 | 0x20000}`, expect.any(Number));
    });

    // The key went out already: an error would have a model press it again
    it('should not fail a pressed combination when the release fails', async () => {
      mockSend.mockRejectedValueOnce(new Error('CoDriver: the macOS helper did not answer'));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});

      await expect(controller.key({ key: 'cmd+n' })).resolves.toBeUndefined();

      expect(robot.keyTap).toHaveBeenCalledTimes(1);
      expect(log).toHaveBeenCalledWith(expect.stringContaining('did not answer'));
      log.mockRestore();
    });
  });

  describe('scroll (macOS - Swift/CGEvent)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // scroll <x> <y> <vertical> <horizontal>: up and right are positive
    it('should scroll down at position via the event helper', async () => {
      await controller.scroll({ coordinate: [500, 500], direction: 'down', amount: 3 });

      expect(mockSend).toHaveBeenCalledWith('scroll 500 500 -3 0', expect.any(Number));
    });

    it('should scroll up at position', async () => {
      await controller.scroll({ coordinate: [100, 100], direction: 'up', amount: 5 });

      expect(mockSend).toHaveBeenCalledWith('scroll 100 100 5 0', expect.any(Number));
    });

    it('should scroll left', async () => {
      await controller.scroll({ coordinate: [0, 0], direction: 'left', amount: 2 });

      expect(mockSend).toHaveBeenCalledWith('scroll 0 0 0 -2', expect.any(Number));
    });

    it('should scroll right', async () => {
      await controller.scroll({ coordinate: [0, 0], direction: 'right', amount: 4 });

      expect(mockSend).toHaveBeenCalledWith('scroll 0 0 0 4', expect.any(Number));
    });

    it('should scroll whole lines for a fractional amount, as the Int32 conversion did before', async () => {
      // The tool schema allows any number from 1 to 20
      await controller.scroll({ coordinate: [0, 0], direction: 'down', amount: 2.5 });
      await controller.scroll({ coordinate: [0, 0], direction: 'right', amount: 1.9 });

      expect(mockSend).toHaveBeenNthCalledWith(1, 'scroll 0 0 -2 0', expect.any(Number));
      expect(mockSend).toHaveBeenNthCalledWith(2, 'scroll 0 0 0 1', expect.any(Number));
    });
  });

  describe('drag (macOS - Swift/CGEvent)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should drag via the event helper with start and end coordinates', async () => {
      await controller.drag({
        startCoordinate: [100, 200],
        endCoordinate: [300, 400],
      });

      expect(mockSend).toHaveBeenCalledWith('drag 100 200 300 400', expect.any(Number));
    });

    it('should give the helper time for the whole drag (two pauses of 50 ms, 20 steps of 10 ms)', async () => {
      await controller.drag({
        startCoordinate: [0, 0],
        endCoordinate: [100, 100],
      });

      expect(mockSend.mock.calls[0]![1]).toBeGreaterThanOrEqual(300);
    });
  });

  // robotjs moves the cursor with SendInput's normalized coordinates, which Windows maps back one
  // pixel short: moveMouse(1450, 1125) clicked at (1449, 1124) (measured on Windows 11). The
  // helper puts it with SetCursorPos, exactly; robotjs still presses the buttons.
  describe('click (Windows - helper + robotjs)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
      mockWinIdle.mockReturnValue(true);
      mockWinRequest.mockResolvedValue('moved');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should put the cursor with the helper, then click with robotjs', async () => {
      await controller.click({ coordinate: [100, 200] });

      expect(mockWinRequest).toHaveBeenCalledWith('move', ['100', '200'], expect.any(Number));
      expect(robot.moveMouse).not.toHaveBeenCalled();
      expect(robot.mouseClick).toHaveBeenCalledWith('left');
      expect(mockWinRequest.mock.invocationCallOrder[0]).toBeLessThan(vi.mocked(robot.mouseClick).mock.invocationCallOrder[0]!);
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should right-click and double-click where the helper put the cursor', async () => {
      await controller.click({ coordinate: [50, 75], button: 'right' });
      await controller.click({ coordinate: [300, 400], doubleClick: true });

      expect(mockWinRequest.mock.calls.map((call) => call[1])).toEqual([['50', '75'], ['300', '400']]);
      expect(vi.mocked(robot.mouseClick).mock.calls).toEqual([['right'], ['left', true]]);
    });

    it('should take the desktop pixel a fractional coordinate lies in', async () => {
      await controller.click({ coordinate: [100.7, -200.2] });

      expect(mockWinRequest).toHaveBeenCalledWith('move', ['100', '-201'], expect.any(Number));
    });

    // As with the active-window lookups: a click must not wait for a helper start or a long
    // UI Automation read; it lands one pixel short then, as before the helper
    it('should move with robotjs while the helper is not idle, and start it in the background', async () => {
      mockWinIdle.mockReturnValue(false);

      await controller.click({ coordinate: [100, 200] });

      expect(mockWinRequest).not.toHaveBeenCalled();
      expect(winHelper.wake).toHaveBeenCalled();
      expect(robot.moveMouse).toHaveBeenCalledWith(100, 200);
      expect(robot.mouseClick).toHaveBeenCalledWith('left');
    });

    // A point on no monitor, or a cursor confined by a program (ClipCursor): the helper says
    // where the cursor went instead
    it('should still click, moved by robotjs, when the helper cannot put the cursor', async () => {
      mockWinRequest.mockRejectedValue(new Error('CoDriver: the cursor went to (3840, 1930) instead'));
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});

      await controller.click({ coordinate: [-2000, 2159] });

      expect(robot.moveMouse).toHaveBeenCalledWith(-2000, 2159);
      expect(robot.mouseClick).toHaveBeenCalledWith('left');
      expect(log).toHaveBeenCalledWith(expect.stringContaining('the cursor went to (3840, 1930) instead'));
      log.mockRestore();
    });
  });

  describe('scroll (Windows - helper + robotjs)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
      mockWinIdle.mockReturnValue(true);
      mockWinRequest.mockResolvedValue('moved');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should scroll down at the point the helper put the cursor on', async () => {
      await controller.scroll({ coordinate: [500, 500], direction: 'down', amount: 3 });

      expect(mockWinRequest).toHaveBeenCalledWith('move', ['500', '500'], expect.any(Number));
      expect(robot.moveMouse).not.toHaveBeenCalled();
      expect(robot.scrollMouse).toHaveBeenCalledWith(0, -3);
    });

    it('should scroll up via robotjs on Windows', async () => {
      await controller.scroll({ coordinate: [100, 100], direction: 'up', amount: 5 });

      expect(robot.scrollMouse).toHaveBeenCalledWith(0, 5);
    });

    it('should scroll left via robotjs on Windows', async () => {
      await controller.scroll({ coordinate: [0, 0], direction: 'left', amount: 2 });

      expect(robot.scrollMouse).toHaveBeenCalledWith(-2, 0);
    });

    it('should scroll right via robotjs on Windows', async () => {
      await controller.scroll({ coordinate: [0, 0], direction: 'right', amount: 4 });

      expect(robot.scrollMouse).toHaveBeenCalledWith(4, 0);
    });
  });

  describe('drag (Windows - helper + robotjs)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
      mockWinIdle.mockReturnValue(true);
      mockWinRequest.mockResolvedValue('moved');
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // Measured with a WinForms drag source: the cursor put by SetCursorPos alone did not start a
    // drag-and-drop; robotjs's move as input did, and the helper then corrects its last pixel, so
    // the drop came at (1900, 900) instead of (1899, 899)
    it('should drag with robotjs as input, from and to the pixels the helper puts the cursor on', async () => {
      const order: string[] = [];
      mockWinRequest.mockImplementation(async (_command, args) => {
        order.push(`helper ${args!.join(' ')}`);
        return 'moved';
      });
      vi.mocked(robot.mouseToggle).mockImplementation((state) => { order.push(`button ${state}`); });
      vi.mocked(robot.dragMouse).mockImplementation((x, y) => { order.push(`robotjs ${x} ${y}`); });

      await controller.drag({ startCoordinate: [100, 200], endCoordinate: [300, 400] });

      expect(order).toEqual(['helper 100 200', 'button down', 'robotjs 300 400', 'helper 300 400', 'button up']);
      expect(robot.moveMouse).not.toHaveBeenCalled();
      vi.mocked(robot.mouseToggle).mockReset();
      vi.mocked(robot.dragMouse).mockReset();
    });

    it('should drag with robotjs alone while the helper is not idle', async () => {
      mockWinIdle.mockReturnValue(false);

      await controller.drag({ startCoordinate: [100, 200], endCoordinate: [300, 400] });

      expect(mockWinRequest).not.toHaveBeenCalled();
      expect(robot.moveMouse).toHaveBeenCalledWith(100, 200);
      expect(robot.dragMouse).toHaveBeenCalledWith(300, 400);
      expect(vi.mocked(robot.mouseToggle).mock.calls).toEqual([['down'], ['up']]);
    });

    it('should release the button even if the drag fails', async () => {
      vi.mocked(robot.dragMouse).mockImplementationOnce(() => {
        throw new Error('SendInput failed');
      });

      await expect(controller.drag({ startCoordinate: [100, 200], endCoordinate: [300, 400] })).rejects.toThrow('SendInput failed');

      expect(robot.mouseToggle).toHaveBeenLastCalledWith('up');
    });
  });

  describe('Linux (X11 - robotjs)', () => {
    beforeEach(() => {
      stubLinux();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('click', () => {
      it('should click via robotjs without spawning a process', async () => {
        await controller.click({ coordinate: [100, 200] });

        expect(robot.moveMouse).toHaveBeenCalledWith(100, 200);
        expect(robot.mouseClick).toHaveBeenCalledWith('left');
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should handle right-click and double-click', async () => {
        await controller.click({ coordinate: [50, 75], button: 'right' });
        expect(robot.mouseClick).toHaveBeenCalledWith('right');

        await controller.click({ coordinate: [300, 400], doubleClick: true });
        expect(robot.mouseClick).toHaveBeenCalledWith('left', true);
      });
    });

    describe('type', () => {
      it('should type text via xdotool, which honours the keyboard layout', async () => {
        const stdin = mockSpawnOutcome();

        await controller.type({ text: 'Größe: mail@example.com' });

        expect(mockSpawn).toHaveBeenCalledWith(
          'xdotool',
          ['type', '--delay', '12', '--file', '-'],
          expect.objectContaining({ stdio: ['pipe', 'ignore', 'pipe'] })
        );
        // robotjs would type "@" as "q" on a German layout and drop the umlauts
        expect(robot.typeString).not.toHaveBeenCalled();
        expect(stdin.end).toHaveBeenCalledWith('Größe: mail@example.com');
      });

      it('should pass the text on stdin, never as an argument', async () => {
        mockSpawnOutcome();

        await controller.type({ text: '--window 1 s3cret' });

        const args = mockSpawn.mock.calls[0]![1] as string[];
        expect(args.join(' ')).not.toContain('s3cret');
      });

      it('should type slowly with a longer delay between keys', async () => {
        mockSpawnOutcome();

        await controller.type({ text: 'Hi', slowly: true });

        expect(mockSpawn.mock.calls[0]![1]).toEqual(['type', '--delay', '50', '--file', '-']);
      });

      it('should give long texts enough time to be typed', async () => {
        mockSpawnOutcome();

        await controller.type({ text: 'x'.repeat(2000) });

        const options = mockSpawn.mock.calls[0]![2] as { timeout: number };
        // 2000 characters at 12ms each take 24s
        expect(options.timeout).toBeGreaterThan(24000);
      });

      it('should not start xdotool for empty text', async () => {
        await controller.type({ text: '' });

        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('should report xdotool failures', async () => {
        mockSpawnOutcome({ code: 1, stderr: "Error: Can't open display: (null)\n" });

        await expect(controller.type({ text: 'x' })).rejects.toThrow("Can't open display");
      });

      it('should say how to install a missing xdotool', async () => {
        mockSpawnOutcome({ error: Object.assign(new Error('spawn xdotool ENOENT'), { code: 'ENOENT' }) });

        await expect(controller.type({ text: 'x' })).rejects.toThrow('sudo apt install xdotool');
      });
    });

    describe('key', () => {
      it('should press key combinations via robotjs', async () => {
        await controller.key({ key: 'ctrl+shift+s' });

        expect(robot.keyTap).toHaveBeenCalledWith('s', ['control', 'shift']);
      });
    });

    describe('scroll', () => {
      it('should scroll vertically like on Windows', async () => {
        await controller.scroll({ coordinate: [500, 500], direction: 'down', amount: 3 });
        expect(robot.moveMouse).toHaveBeenCalledWith(500, 500);
        expect(robot.scrollMouse).toHaveBeenCalledWith(0, -3);

        await controller.scroll({ coordinate: [500, 500], direction: 'up', amount: 5 });
        expect(robot.scrollMouse).toHaveBeenCalledWith(0, 5);
      });

      it('should invert the horizontal axis: robotjs sends wheel-left for positive x on X11', async () => {
        await controller.scroll({ coordinate: [0, 0], direction: 'left', amount: 2 });
        expect(robot.scrollMouse).toHaveBeenLastCalledWith(2, 0);

        await controller.scroll({ coordinate: [0, 0], direction: 'right', amount: 4 });
        expect(robot.scrollMouse).toHaveBeenLastCalledWith(-4, 0);
      });
    });

    describe('drag', () => {
      it('should press at the start and release at the end', async () => {
        await controller.drag({ startCoordinate: [100, 200], endCoordinate: [300, 400] });

        expect(robot.moveMouse).toHaveBeenCalledWith(100, 200);
        expect(vi.mocked(robot.mouseToggle).mock.calls).toEqual([['down'], ['up']]);
        expect(robot.dragMouse).toHaveBeenLastCalledWith(300, 400);
      });

      it('should move in steps so toolkits notice the drag', async () => {
        await controller.drag({ startCoordinate: [0, 0], endCoordinate: [200, 100] });

        const moves = vi.mocked(robot.dragMouse).mock.calls;
        expect(moves).toHaveLength(20);
        expect(moves[0]).toEqual([10, 5]);
        expect(moves[9]).toEqual([100, 50]);
        // Button goes down before the first move and up after the last
        const [down, up] = vi.mocked(robot.mouseToggle).mock.invocationCallOrder;
        const order = vi.mocked(robot.dragMouse).mock.invocationCallOrder;
        expect(down).toBeLessThan(order[0]!);
        expect(up).toBeGreaterThan(order.at(-1)!);
      });

      it('should release the button even if moving fails', async () => {
        vi.mocked(robot.dragMouse).mockImplementationOnce(() => {
          throw new Error('X connection lost');
        });

        await expect(
          controller.drag({ startCoordinate: [0, 0], endCoordinate: [200, 100] })
        ).rejects.toThrow('X connection lost');
        expect(robot.mouseToggle).toHaveBeenLastCalledWith('up');
      });
    });

    describe('Wayland', () => {
      beforeEach(() => {
        stubLinux('wayland');
      });

      it('should reject every kind of input without touching robotjs', async () => {
        const wayland = 'does not support Wayland';

        await expect(controller.click({ coordinate: [1, 1] })).rejects.toThrow(wayland);
        await expect(controller.type({ text: 'x' })).rejects.toThrow(wayland);
        await expect(controller.key({ key: 'enter' })).rejects.toThrow(wayland);
        await expect(controller.scroll({ coordinate: [1, 1], direction: 'down' })).rejects.toThrow(wayland);
        await expect(
          controller.drag({ startCoordinate: [1, 1], endCoordinate: [2, 2] })
        ).rejects.toThrow(wayland);

        for (const fn of [robot.moveMouse, robot.mouseClick, robot.mouseToggle, robot.typeString, robot.keyTap, robot.scrollMouse]) {
          expect(fn).not.toHaveBeenCalled();
        }
        expect(mockSpawn).not.toHaveBeenCalled();
      });
    });

    it('should reject input when there is no display at all', async () => {
      stubLinux('none');

      await expect(controller.click({ coordinate: [1, 1] })).rejects.toThrow('DISPLAY is not set');
    });
  });
});
