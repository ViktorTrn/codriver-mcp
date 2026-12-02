import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock child_process
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// Linux reads process names from /proc/<pid>/comm
vi.mock('node:fs/promises', () => ({
  readFile: vi.fn(),
}));

// macOS lists windows and activates apps through one-shot runs of the Swift helper, and asks the
// long-running one for the active window
vi.mock('../src/modules/mac-helper.js', () => ({
  macHelper: { query: vi.fn(), request: vi.fn(), isIdle: vi.fn(() => true), wake: vi.fn() },
}));

// Windows asks the long-running C# helper
vi.mock('../src/modules/win-helper.js', () => ({
  winHelper: { request: vi.fn(), isIdle: vi.fn(() => true), wake: vi.fn() },
}));

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { WindowManager, parseExtents, parseXwininfo } from '../src/modules/window-manager.js';
import { macHelper } from '../src/modules/mac-helper.js';
import { winHelper } from '../src/modules/win-helper.js';
import { callsOf, exitError, mockCommands, stubLinux } from './helpers/linux.js';
import type { Responder } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);
const mockReadFile = vi.mocked(readFile);
const mockQuery = vi.mocked(macHelper.query);
const mockMacRequest = vi.mocked(macHelper.request);
const mockRequest = vi.mocked(winHelper.request);

function mockExecSuccess(stdout: string) {
  mockExecFile.mockImplementation((cmd, _args, _opts, callback) => {
    const cb = typeof _opts === 'function' ? _opts : callback;
    if (typeof cb === 'function') {
      (cb as (err: Error | null, result: { stdout: string; stderr: string }) => void)(null, {
        stdout,
        stderr: '',
      });
    }
    return undefined as never;
  });
}

function mockExecError(message: string) {
  mockExecFile.mockImplementation((cmd, _args, _opts, callback) => {
    const cb = typeof _opts === 'function' ? _opts : callback;
    if (typeof cb === 'function') {
      (cb as (err: Error | null) => void)(new Error(message));
    }
    return undefined as never;
  });
}

const sampleWindows = [
  { processName: 'Finder', title: 'Desktop', x: 0, y: 25, width: 1920, height: 1055, isFocused: true, windowId: 42 },
  { processName: 'Safari', title: 'Google', x: 100, y: 50, width: 1200, height: 800, isFocused: false, windowId: 55 },
];

describe('WindowManager', () => {
  let wm: WindowManager;

  beforeEach(() => {
    vi.clearAllMocks();
    wm = new WindowManager();
  });

  describe('macOS', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('listWindows', () => {
      it('should parse the helper\'s JSON window list into WindowInfo array', async () => {
        mockQuery.mockResolvedValue(`${JSON.stringify(sampleWindows)}\n`);

        const windows = await wm.listWindows();

        expect(windows).toHaveLength(2);
        expect(windows[0]).toEqual({
          id: 42,
          processName: 'Finder',
          title: 'Desktop',
          x: 0,
          y: 25,
          width: 1920,
          height: 1055,
          isFocused: true,
        });
        expect(windows[1]).toEqual({
          id: 55,
          processName: 'Safari',
          title: 'Google',
          x: 100,
          y: 50,
          width: 1200,
          height: 800,
          isFocused: false,
        });

        expect(mockQuery).toHaveBeenCalledWith(['windows']);
        // No Swift compiled per call any more
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should return empty array for no windows', async () => {
        mockQuery.mockResolvedValue('[]\n');

        const windows = await wm.listWindows();
        expect(windows).toHaveLength(0);
      });

      it('should report a helper failure', async () => {
        mockQuery.mockRejectedValue(new Error('CoDriver could not build its macOS helper: boom'));

        await expect(wm.listWindows()).rejects.toThrow('Failed to list windows: CoDriver could not build');
      });
    });

    describe('getActiveWindow', () => {
      // The Accessibility API answers fresh in a process that waits on stdin, unlike AppKit's
      // frontmost app, so the long-running helper can answer (measured)
      it('should ask the long-running helper for the window with the keyboard focus, not list all windows', async () => {
        mockMacRequest.mockResolvedValue('{"id":91,"title":"Unbenannt","processName":"TextEdit"}');

        await expect(wm.getActiveWindow()).resolves.toEqual({ id: 91, title: 'Unbenannt', processName: 'TextEdit' });
        expect(mockMacRequest).toHaveBeenCalledWith('active');
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it('should return null when the app with the keyboard focus has no focused window', async () => {
        mockMacRequest.mockResolvedValue('null');

        await expect(wm.getActiveWindow()).resolves.toBeNull();
      });

      // A window the on-screen list does not show (or not with its frame) has no window ID
      it('should pass on a focused window without an ID, and one without a title', async () => {
        mockMacRequest.mockResolvedValue('{"title":"","processName":"TextEdit"}');

        await expect(wm.getActiveWindow()).resolves.toEqual({ title: '', processName: 'TextEdit' });
      });

      it('should fail with the helper\'s reason when it cannot tell', async () => {
        mockMacRequest.mockRejectedValue(new Error('CoDriver: the app with the keyboard focus cannot be read (AX error -25204)'));

        await expect(wm.getActiveWindow()).rejects.toThrow('AX error -25204');
      });

      // As on Windows: a lookup that only adds information never waits
      it('should ask with a short timeout when the lookup is only wanted if the helper is idle', async () => {
        mockMacRequest.mockResolvedValue('null');

        await wm.getActiveWindow({ ifIdle: true });

        expect(mockMacRequest).toHaveBeenCalledWith('active', 3000);
      });

      it('should not wait for a helper that is busy or not running in that case, only wake it', async () => {
        vi.mocked(macHelper.isIdle).mockReturnValueOnce(false);

        await expect(wm.getActiveWindow({ ifIdle: true })).rejects.toThrow('not idle');
        expect(macHelper.wake).toHaveBeenCalled();
        expect(mockMacRequest).not.toHaveBeenCalled();
      });

      it('should wait for the answer when it is required', async () => {
        vi.mocked(macHelper.isIdle).mockReturnValue(false);
        mockMacRequest.mockResolvedValue('null');

        await expect(wm.getActiveWindow()).resolves.toBeNull();
        expect(mockMacRequest).toHaveBeenCalledWith('active');
        vi.mocked(macHelper.isIdle).mockReturnValue(true);
      });
    });

    describe('windowFrame', () => {
      // A ref click asks before every click, so it goes to the long-running helper, not a fresh
      // window list (35 to 80 ms per start)
      it('should ask the long-running helper where the window lies now', async () => {
        mockMacRequest.mockResolvedValue('{"x":162,"y":196,"width":640,"height":432}');

        await expect(wm.windowFrame(1902)).resolves.toEqual({ x: 162, y: 196, width: 640, height: 432 });
        expect(mockMacRequest).toHaveBeenCalledWith('frame 1902');
        expect(mockQuery).not.toHaveBeenCalled();
      });

      it('should return null for a window that is not on screen', async () => {
        mockMacRequest.mockResolvedValue('null');

        await expect(wm.windowFrame(1902)).resolves.toBeNull();
      });
    });

    describe('focusWindow', () => {
      it('should call osascript to focus window', async () => {
        mockExecSuccess('focused');

        await expect(wm.focusWindow('Safari')).resolves.toBeUndefined();
        expect(mockExecFile).toHaveBeenCalledWith(
          'osascript',
          expect.any(Array),
          expect.any(Function)
        );
      });

      it('should throw when window not found', async () => {
        mockExecSuccess('not found');

        await expect(wm.focusWindow('NonExistent')).rejects.toThrow('not found');
      });

      it('should activate the app by name when AppleScript is not allowed to look at windows', async () => {
        mockExecError('osascript: execution error: not allowed assistive access (-25211)');
        mockQuery.mockResolvedValue('focused\n');

        await expect(wm.focusWindow('Safari')).resolves.toBeUndefined();
        expect(mockQuery).toHaveBeenCalledWith(['activate', 'Safari']);
      });

      it('should say so when no app matches in that case either', async () => {
        mockExecError('osascript: execution error: not allowed assistive access (-25211)');
        mockQuery.mockResolvedValue('not found\n');

        await expect(wm.focusWindow('Nowhere')).rejects.toThrow('No app matching "Nowhere" found');
      });

      // The helper picks the app as desktop_read_ui does (matchApp): an exact name first, and a part
      // of several apps' names brings none of them to the front
      it('should name the apps when several match in that case', async () => {
        mockExecError('osascript: execution error: not allowed assistive access (-25211)');
        mockQuery.mockResolvedValue('several Code, Code - Insiders\n');

        await expect(wm.focusWindow('Cod')).rejects.toThrow('Several apps match "Cod": Code, Code - Insiders');
      });
    });
  });

  describe('Windows', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('listWindows', () => {
      it('should parse the helper\'s JSON window list into WindowInfo array', async () => {
        mockRequest.mockResolvedValue(JSON.stringify(sampleWindows));

        const windows = await wm.listWindows();

        expect(windows).toHaveLength(2);
        expect(windows[0]).toEqual({
          id: 42,
          processName: 'Finder',
          title: 'Desktop',
          x: 0,
          y: 25,
          width: 1920,
          height: 1055,
          isFocused: true,
        });

        expect(mockRequest).toHaveBeenCalledWith('windows');
        // No PowerShell started per call any more
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should return empty array for no windows', async () => {
        mockRequest.mockResolvedValue('[]');

        const windows = await wm.listWindows();
        expect(windows).toHaveLength(0);
      });

      it('should report a helper failure', async () => {
        mockRequest.mockRejectedValue(new Error('CoDriver could not start its Windows helper (code 1)'));

        await expect(wm.listWindows()).rejects.toThrow('Failed to list windows: CoDriver could not start');
      });
    });

    describe('getActiveWindow', () => {
      it('should ask the helper for the foreground window instead of listing all windows', async () => {
        mockRequest.mockResolvedValue('{"id":42,"title":"Rechner"}');

        await expect(wm.getActiveWindow()).resolves.toEqual({ id: 42, title: 'Rechner' });
        expect(mockRequest).toHaveBeenCalledWith('active');
        expect(mockRequest).not.toHaveBeenCalledWith('windows');
      });

      it('should return null when no listed window is active', async () => {
        mockRequest.mockResolvedValue('null');

        await expect(wm.getActiveWindow()).resolves.toBeNull();
      });

      it('should ask with a short timeout when the lookup is only wanted if the helper is idle', async () => {
        vi.mocked(winHelper.isIdle).mockReturnValue(true);
        mockRequest.mockResolvedValue('null');

        await wm.getActiveWindow({ ifIdle: true });

        expect(mockRequest).toHaveBeenCalledWith('active', [], 2000);
      });

      it('should not wait for a helper that is busy or not running in that case, only wake it', async () => {
        vi.mocked(winHelper.isIdle).mockReturnValueOnce(false);

        await expect(wm.getActiveWindow({ ifIdle: true })).rejects.toThrow('not idle');
        expect(mockRequest).not.toHaveBeenCalled();
        // So the next lookup finds it running, unless it failed to start a moment ago
        expect(winHelper.wake).toHaveBeenCalled();
      });
    });

    describe('windowFrame', () => {
      // Its own command, not the window list: the list keeps minimized windows (at -32000) and
      // those on another virtual desktop (cloaked, still visible to IsWindowVisible)
      it('should ask the helper for the window by its handle', async () => {
        mockRequest.mockResolvedValue('{"x":0,"y":0,"width":1920,"height":1040}');

        await expect(wm.windowFrame(2048)).resolves.toEqual({ x: 0, y: 0, width: 1920, height: 1040 });
        expect(mockRequest).toHaveBeenCalledWith('frame', ['2048']);
        expect(mockRequest).not.toHaveBeenCalledWith('windows');
      });

      it('should return null for a window that is not on screen', async () => {
        mockRequest.mockResolvedValue('null');

        await expect(wm.windowFrame(2048)).resolves.toBeNull();
      });
    });

    describe('focusWindow', () => {
      it('should focus the window through the helper, the title passed as an argument', async () => {
        mockRequest.mockResolvedValue('focused');

        await expect(wm.focusWindow('Viktor’s "Notizen"')).resolves.toBeUndefined();
        expect(mockRequest).toHaveBeenCalledWith('focus', ['Viktor’s "Notizen"']);
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should throw when window not found', async () => {
        mockRequest.mockResolvedValue('not found');

        await expect(wm.focusWindow('NonExistent')).rejects.toThrow('Window with title containing "NonExistent" not found');
      });

      it('should say so when Windows keeps another window in front, instead of reporting success', async () => {
        mockRequest.mockResolvedValue('refused {"id":7,"title":"YouTube - Google Chrome"}');

        await expect(wm.focusWindow('Total Commander')).rejects.toThrow(
          'Windows did not bring the window "Total Commander" to the front; "YouTube - Google Chrome" stays active.',
        );
      });

      it('should say so when no window is in front either', async () => {
        mockRequest.mockResolvedValue('refused null');

        await expect(wm.focusWindow('Total Commander')).rejects.toThrow(
          'Windows did not bring the window "Total Commander" to the front.',
        );
      });

      it('should report a helper failure', async () => {
        mockRequest.mockRejectedValue(new Error('CoDriver: the Windows helper did not answer "focus".'));

        await expect(wm.focusWindow('Notepad')).rejects.toThrow('Failed to focus window');
      });
    });
  });

  describe('Linux (X11)', () => {
    // Captured on Linux Mint (Xfwm4): a panel, a framed terminal and a client-side decorated app
    const WMCTRL_LIST = [
      '0x00e00003 -1 11072  xfce4-panel.Xfce4-panel  mint xfce4-panel',
      '0x04a00003  0 13822  xfce4-terminal.Xfce4-terminal  mint Terminal - vtl@mint: ~',
      '0x01000003  0 0      com.anthropic.claude.com.anthropic.Claude  mint Claude',
      '',
    ].join('\n');

    function xwininfo(x: number, y: number, width: number, height: number, mapState = 'IsViewable') {
      return [
        '',
        'xwininfo: Window id: 0x4a00003 "Terminal"',
        '',
        `  Absolute upper-left X:  ${x}`,
        `  Absolute upper-left Y:  ${y}`,
        '  Relative upper-left X:  3',
        '  Relative upper-left Y:  24',
        `  Width: ${width}`,
        `  Height: ${height}`,
        '  Depth: 32',
        '  Border width: 0',
        `  Map State: ${mapState}`,
        '  Override Redirect State: no',
        '',
      ].join('\n');
    }

    const NO_EXTENTS = '_NET_FRAME_EXTENTS:  not found.\n_GTK_FRAME_EXTENTS:  not found.\n';

    /** Geometry and extents per window ID, as the X server reports them */
    const GEOMETRY: Record<string, { info: string; props: string }> = {
      '0xe00003': { info: xwininfo(0, 867, 1600, 33), props: NO_EXTENTS },
      // Client area inside a frame with a 24px title bar
      '0x4a00003': {
        info: xwininfo(942, 426, 655, 438),
        props: '_NET_FRAME_EXTENTS(CARDINAL) = 3, 3, 24, 3\n_GTK_FRAME_EXTENTS:  not found.\n',
      },
      // Client-side decorations: the X window includes an invisible shadow margin
      '0x1000003': {
        info: xwininfo(184, 23, 1232, 842),
        props: '_NET_FRAME_EXTENTS(CARDINAL) = 0, 0, 0, 0\n_GTK_FRAME_EXTENTS(CARDINAL) = 16, 16, 10, 32\n',
      },
    };

    function mockDesktop(overrides: Record<string, Responder> = {}) {
      mockCommands(mockExecFile, {
        wmctrl: WMCTRL_LIST,
        xdotool: `${0x04a00003}\n`,
        xwininfo: (args) => GEOMETRY[args[1]!]!.info,
        xprop: (args) => GEOMETRY[args[1]!]!.props,
        ...overrides,
      });
    }

    beforeEach(() => {
      stubLinux();
      mockReadFile.mockImplementation((async (path: string) => {
        if (path === '/proc/13822/comm') return 'xfce4-terminal\n';
        if (path === '/proc/11072/comm') return 'xfce4-panel\n';
        throw new Error('ENOENT');
      }) as never);
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('getActiveWindow', () => {
      const xdotool = (name: string | Error, active: string | Error = '77594627\n'): Responder =>
        (args) => (args[0] === 'getactivewindow' ? active : name);

      it('should return the id and title of the active window', async () => {
        mockCommands(mockExecFile, { xdotool: xdotool('Terminal - vtl@mint: ~\n') });

        expect(await wm.getActiveWindow()).toEqual({ id: 77594627, title: 'Terminal - vtl@mint: ~' });
        expect(callsOf(mockExecFile, 'xdotool')).toEqual([['getactivewindow'], ['getwindowname', '77594627']]);
      });

      it('should return null when no window is active', async () => {
        mockCommands(mockExecFile, { xdotool: xdotool('', exitError(1)) });

        expect(await wm.getActiveWindow()).toBeNull();
      });

      it('should return an empty title for a window closed in the meantime', async () => {
        mockCommands(mockExecFile, { xdotool: xdotool(exitError(1, 'BadWindow')) });

        expect(await wm.getActiveWindow()).toEqual({ id: 77594627, title: '' });
      });

      it('should reject a Wayland session', async () => {
        stubLinux('wayland');

        await expect(wm.getActiveWindow()).rejects.toThrow(/Wayland/);
      });
    });

    describe('listWindows', () => {
      it('should list windows from wmctrl with their process names', async () => {
        mockDesktop();

        const windows = await wm.listWindows();

        expect(windows.map((w) => [w.id, w.title, w.processName])).toEqual([
          [0x00e00003, 'xfce4-panel', 'xfce4-panel'],
          [0x04a00003, 'Terminal - vtl@mint: ~', 'xfce4-terminal'],
          // No PID announced: fall back to WM_CLASS
          [0x01000003, 'Claude', 'com.anthropic.claude.com.anthropic.Claude'],
        ]);
      });

      it('should report the bounds including the window manager frame', async () => {
        mockDesktop();

        const terminal = (await wm.listWindows())[1]!;

        // Client 655x438 at (942, 426) plus frame 3/3/24/3
        expect(terminal).toMatchObject({ x: 939, y: 402, width: 661, height: 465 });
      });

      it('should exclude the invisible shadow of client-side decorated windows', async () => {
        mockDesktop();

        const claude = (await wm.listWindows())[2]!;

        expect(claude).toMatchObject({ x: 200, y: 33, width: 1200, height: 800 });
      });

      it('should read geometry from xwininfo instead of wmctrl -G or xdotool', async () => {
        mockDesktop();

        await wm.listWindows();

        // Both report positions shifted by the frame size, see parseXwininfo
        expect(callsOf(mockExecFile, 'wmctrl')).toEqual([['-l', '-p', '-x']]);
        expect(callsOf(mockExecFile, 'xdotool')).toEqual([['getactivewindow']]);
        expect(callsOf(mockExecFile, 'xwininfo')).toContainEqual(['-id', '0x4a00003']);
        expect(callsOf(mockExecFile, 'xprop')).toContainEqual(
          ['-id', '0x4a00003', '_NET_FRAME_EXTENTS', '_GTK_FRAME_EXTENTS']
        );
      });

      it('should mark the active window as focused', async () => {
        mockDesktop();

        const windows = await wm.listWindows();

        expect(windows.map((w) => w.isFocused)).toEqual([false, true, false]);
      });

      it('should focus none when no window is active', async () => {
        mockDesktop({ xdotool: exitError(1) });

        const windows = await wm.listWindows();

        expect(windows.every((w) => !w.isFocused)).toBe(true);
      });

      it('should flag minimized windows as not visible', async () => {
        mockDesktop({
          xwininfo: (args) =>
            args[1] === '0x4a00003' ? xwininfo(942, 426, 655, 438, 'IsUnMapped') : GEOMETRY[args[1]!]!.info,
        });

        const windows = await wm.listWindows();

        expect(windows.map((w) => w.isVisible)).toEqual([true, false, true]);
      });

      it('should leave out a window that closed while the list was being built', async () => {
        // xwininfo and xprop exit 1 with an X error for an ID that no longer exists
        const gone = exitError(1, 'X Error of failed request:  BadWindow (invalid Window parameter)');
        mockDesktop({
          xwininfo: (args) => (args[1] === '0x4a00003' ? gone : GEOMETRY[args[1]!]!.info),
          xprop: (args) => (args[1] === '0x4a00003' ? gone : GEOMETRY[args[1]!]!.props),
        });

        const windows = await wm.listWindows();

        expect(windows.map((w) => w.title)).toEqual(['xfce4-panel', 'Claude']);
      });

      it('should still fail when geometry cannot be read for another reason', async () => {
        // A timeout kills the tool: no exit code
        mockDesktop({ xwininfo: exitError(null as never) });

        await expect(wm.listWindows()).rejects.toThrow('Failed to list windows');
      });

      it('should return an empty array when there are no windows', async () => {
        mockDesktop({ wmctrl: '' });

        await expect(wm.listWindows()).resolves.toEqual([]);
      });

      it('should say how to install a missing tool', async () => {
        mockDesktop({ wmctrl: exitError('ENOENT') });
        await expect(wm.listWindows()).rejects.toThrow('wmctrl is not installed');

        mockDesktop({ xdotool: exitError('ENOENT') });
        await expect(wm.listWindows()).rejects.toThrow('sudo apt install xdotool');

        mockDesktop({ xwininfo: exitError('ENOENT') });
        await expect(wm.listWindows()).rejects.toThrow('sudo apt install x11-utils');
      });

      it('should reject Wayland sessions without running any command', async () => {
        stubLinux('wayland');
        mockDesktop();

        await expect(wm.listWindows()).rejects.toThrow('does not support Wayland');
        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });

    describe('focusWindow', () => {
      it('should focus a window by title via wmctrl -a', async () => {
        mockDesktop();

        await expect(wm.focusWindow('Terminal')).resolves.toBeUndefined();
        expect(callsOf(mockExecFile, 'wmctrl')).toEqual([['-a', 'Terminal']]);
      });

      it('should focus a window by numeric ID', async () => {
        mockDesktop();

        await wm.focusWindow(0x04a00003);

        expect(callsOf(mockExecFile, 'wmctrl')).toEqual([['-i', '-a', '0x4a00003']]);
      });

      it('should pass titles that look like options as a single argument', async () => {
        mockDesktop();

        await wm.focusWindow('-c; rm -rf ~');

        expect(callsOf(mockExecFile, 'wmctrl')).toEqual([['-a', '-c; rm -rf ~']]);
      });

      it('should throw when no window matches the title', async () => {
        // wmctrl exits 1 without any output
        mockDesktop({ wmctrl: exitError(1) });

        await expect(wm.focusWindow('NonExistent')).rejects.toThrow(
          'Window with title containing "NonExistent" not found'
        );
      });

      it('should throw when the window ID does not exist', async () => {
        mockDesktop({ wmctrl: exitError(1, 'X Error of failed request:  BadWindow (invalid Window parameter)') });

        await expect(wm.focusWindow(0x09999999)).rejects.toThrow('not found');
      });

      it('should not report other wmctrl failures as a missing window', async () => {
        mockDesktop({ wmctrl: exitError(1, 'Cannot open display.') });

        await expect(wm.focusWindow('Terminal')).rejects.toThrow('Failed to focus window');
      });

      it('should reject Wayland sessions', async () => {
        stubLinux('wayland');
        mockDesktop();

        await expect(wm.focusWindow('Terminal')).rejects.toThrow('does not support Wayland');
        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });

    describe('parseXwininfo', () => {
      it('should read the absolute client geometry, not the frame-relative one', () => {
        expect(parseXwininfo(xwininfo(942, 426, 655, 438))).toEqual({
          x: 942, y: 426, width: 655, height: 438, viewable: true,
        });
      });

      it('should handle negative coordinates and unmapped windows', () => {
        expect(parseXwininfo(xwininfo(-1280, -20, 800, 600, 'IsUnMapped'))).toEqual({
          x: -1280, y: -20, width: 800, height: 600, viewable: false,
        });
      });

      it('should return null for unexpected output', () => {
        expect(parseXwininfo('xwininfo: error: No such window with id 0x123')).toBeNull();
      });
    });

    describe('parseExtents', () => {
      it('should read left, right, top, bottom', () => {
        const props = '_NET_FRAME_EXTENTS(CARDINAL) = 3, 3, 24, 3\n_GTK_FRAME_EXTENTS(CARDINAL) = 16, 16, 10, 32\n';

        expect(parseExtents(props, '_NET_FRAME_EXTENTS')).toEqual([3, 3, 24, 3]);
        expect(parseExtents(props, '_GTK_FRAME_EXTENTS')).toEqual([16, 16, 10, 32]);
      });

      it('should default to zero when the property is not set', () => {
        expect(parseExtents(NO_EXTENTS, '_NET_FRAME_EXTENTS')).toEqual([0, 0, 0, 0]);
      });
    });
  });

  describe('unsupported platform', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'freebsd' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should throw for listWindows on unsupported platform', async () => {
      await expect(wm.listWindows()).rejects.toThrow('not implemented');
    });

    it('should throw for focusWindow on unsupported platform', async () => {
      await expect(wm.focusWindow('test')).rejects.toThrow('not implemented');
    });

    it('should throw for getActiveWindow instead of asking the macOS helper', async () => {
      await expect(wm.getActiveWindow()).rejects.toThrow('not implemented');
      expect(mockMacRequest).not.toHaveBeenCalled();
    });
  });
});
