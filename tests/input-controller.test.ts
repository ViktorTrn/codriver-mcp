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

import robot from '@jitsi/robotjs';
import { execFile, spawn } from 'node:child_process';
import { InputController } from '../src/modules/input-controller.js';
import { stubLinux } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);
const mockSpawn = vi.mocked(spawn);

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

    it('should call Swift for left click', async () => {
      await controller.click({ coordinate: [100, 200] });

      expect(mockExecFile).toHaveBeenCalledWith(
        'swift',
        expect.any(Array),
        expect.objectContaining({ timeout: 10000 }),
        expect.any(Function)
      );
      // Swift code should contain the coordinates
      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('CGPoint(x: 100, y: 200)');
      expect(swiftArgs[1]).toContain('.leftMouseDown');
    });

    it('should handle right-click', async () => {
      await controller.click({ coordinate: [50, 75], button: 'right' });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('.rightMouseDown');
    });

    it('should handle double-click', async () => {
      await controller.click({ coordinate: [300, 400], doubleClick: true });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('mouseEventClickState');
    });
  });

  describe('type', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should type text at once', async () => {
      await controller.type({ text: 'Hello World' });

      expect(robot.typeString).toHaveBeenCalledWith('Hello World');
    });

    it('should type text slowly (char by char)', async () => {
      await controller.type({ text: 'Hi', slowly: true });

      expect(robot.typeString).toHaveBeenCalledTimes(2);
      expect(robot.typeString).toHaveBeenCalledWith('H');
      expect(robot.typeString).toHaveBeenCalledWith('i');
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
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  describe('key (macOS)', () => {
    // CGEventFlags: control 0x40000, shift 0x20000, command 0x100000,
    // numeric pad 0x200000, secondary fn 0x800000
    const swiftScript = () => (mockExecFile.mock.calls[0]![1] as string[])[1]!;

    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should send arrow keys with the flags of a physical arrow key, so system shortcuts fire', async () => {
      await controller.key({ key: 'ctrl+left' });

      expect(robot.keyTap).not.toHaveBeenCalled();
      expect(mockExecFile).toHaveBeenCalledWith('swift', ['-e', expect.any(String)], expect.anything(), expect.any(Function));
      expect(swiftScript()).toContain('virtualKey: 123');
      expect(swiftScript()).toContain(`rawValue: ${0x40000 | 0x200000 | 0x800000}`);
    });

    it('should combine several modifiers with the arrow key flags', async () => {
      await controller.key({ key: 'cmd+shift+up' });

      expect(swiftScript()).toContain('virtualKey: 126');
      expect(swiftScript()).toContain(`rawValue: ${0x100000 | 0x20000 | 0x200000 | 0x800000}`);
    });

    it('should repeat an arrow key within a single Swift call', async () => {
      await controller.key({ key: 'down', repeat: 3 });

      expect(mockExecFile).toHaveBeenCalledTimes(1);
      expect(swiftScript()).toContain('virtualKey: 125');
      expect(swiftScript()).toContain(`rawValue: ${0x200000 | 0x800000}`);
      expect(swiftScript()).toContain('0..<3');
    });

    it('should give the Swift call time for the largest repeat count (100 presses at 70 ms)', async () => {
      await controller.key({ key: 'right', repeat: 100 });

      const options = mockExecFile.mock.calls[0]![2] as { timeout: number };
      expect(options.timeout).toBeGreaterThanOrEqual(10000 + 100 * 70);
    });

    it('should press other keys via robotjs as before', async () => {
      await controller.key({ key: 'ctrl+c' });

      expect(robot.keyTap).toHaveBeenCalledWith('c', ['control']);
      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });

  describe('scroll (macOS - Swift/CGEvent)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should scroll down at position via Swift', async () => {
      await controller.scroll({ coordinate: [500, 500], direction: 'down', amount: 3 });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('CGPoint(x: 500, y: 500)');
      expect(swiftArgs[1]).toContain('wheel1: Int32(-3)');
    });

    it('should scroll up at position', async () => {
      await controller.scroll({ coordinate: [100, 100], direction: 'up', amount: 5 });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('wheel1: Int32(5)');
    });

    it('should scroll left', async () => {
      await controller.scroll({ coordinate: [0, 0], direction: 'left', amount: 2 });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('wheel2: Int32(-2)');
    });

    it('should scroll right', async () => {
      await controller.scroll({ coordinate: [0, 0], direction: 'right', amount: 4 });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('wheel2: Int32(4)');
    });
  });

  describe('drag (macOS - Swift/CGEvent)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should drag via Swift with start and end coordinates', async () => {
      await controller.drag({
        startCoordinate: [100, 200],
        endCoordinate: [300, 400],
      });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('CGPoint(x: 100, y: 200)');
      expect(swiftArgs[1]).toContain('CGPoint(x: 300, y: 400)');
      expect(swiftArgs[1]).toContain('.leftMouseDown');
      expect(swiftArgs[1]).toContain('.leftMouseDragged');
      expect(swiftArgs[1]).toContain('.leftMouseUp');
    });

    it('should use smooth drag with steps', async () => {
      await controller.drag({
        startCoordinate: [0, 0],
        endCoordinate: [100, 100],
      });

      const swiftArgs = mockExecFile.mock.calls[0][1] as string[];
      expect(swiftArgs[1]).toContain('let steps = 20');
    });
  });

  describe('click (Windows - robotjs)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should use robotjs for left click on Windows', async () => {
      await controller.click({ coordinate: [100, 200] });

      expect(robot.moveMouse).toHaveBeenCalledWith(100, 200);
      expect(robot.mouseClick).toHaveBeenCalledWith('left');
      expect(mockExecFile).not.toHaveBeenCalled();
    });

    it('should use robotjs for right click on Windows', async () => {
      await controller.click({ coordinate: [50, 75], button: 'right' });

      expect(robot.moveMouse).toHaveBeenCalledWith(50, 75);
      expect(robot.mouseClick).toHaveBeenCalledWith('right');
    });

    it('should handle double-click on Windows', async () => {
      await controller.click({ coordinate: [300, 400], doubleClick: true });

      expect(robot.moveMouse).toHaveBeenCalledWith(300, 400);
      expect(robot.mouseClick).toHaveBeenCalledWith('left', true);
    });
  });

  describe('scroll (Windows - robotjs)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should scroll down via robotjs on Windows', async () => {
      await controller.scroll({ coordinate: [500, 500], direction: 'down', amount: 3 });

      expect(robot.moveMouse).toHaveBeenCalledWith(500, 500);
      expect(robot.scrollMouse).toHaveBeenCalledWith(0, -3);
    });

    it('should scroll up via robotjs on Windows', async () => {
      await controller.scroll({ coordinate: [100, 100], direction: 'up', amount: 5 });

      expect(robot.moveMouse).toHaveBeenCalledWith(100, 100);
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

  describe('drag (Windows - robotjs)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should drag via robotjs on Windows', async () => {
      await controller.drag({
        startCoordinate: [100, 200],
        endCoordinate: [300, 400],
      });

      expect(robot.moveMouse).toHaveBeenCalledWith(100, 200);
      expect(robot.mouseToggle).toHaveBeenCalledWith('down');
      expect(robot.dragMouse).toHaveBeenCalledWith(300, 400);
      expect(robot.mouseToggle).toHaveBeenCalledWith('up');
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
