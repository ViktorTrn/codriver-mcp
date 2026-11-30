import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
  execFile: vi.fn(),
  execFileSync: vi.fn(),
}));

// Reads the real helper scripts unless a test says otherwise
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, readFileSync: vi.fn(actual.readFileSync) };
});

import { spawn, execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import {
  ActivityIndicator,
  createActivityIndicator,
  DEFAULT_IDLE_MS,
} from '../src/modules/activity-indicator.js';
import { PS_FLAGS } from '../src/modules/powershell.js';
import { stubLinux } from './helpers/linux.js';

const mockSpawn = vi.mocked(spawn);
const mockExecFileSync = vi.mocked(execFileSync);
const mockReadFileSync = vi.mocked(readFileSync);

/** Stand-in for the overlay helper process */
class FakeHelper extends EventEmitter {
  stdin = { writable: true, write: vi.fn(), on: vi.fn(), unref: vi.fn() };
  kill = vi.fn();
  unref = vi.fn();

  /** Commands received so far */
  get commands(): string[] {
    return this.stdin.write.mock.calls.map((call) => String(call[0]).trim());
  }
}

/** Make spawn hand out fresh fake helpers and collect them */
function fakeHelpers(): FakeHelper[] {
  const helpers: FakeHelper[] = [];
  mockSpawn.mockImplementation((() => {
    const helper = new FakeHelper();
    helpers.push(helper);
    return helper;
  }) as never);
  return helpers;
}

describe('ActivityIndicator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useFakeTimers();
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  describe('Linux (X11)', () => {
    beforeEach(() => {
      stubLinux();
    });

    it('should start the overlay helper and show the border on the first tool call', () => {
      const helpers = fakeHelpers();

      new ActivityIndicator().begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const [cmd, args, options] = mockSpawn.mock.calls[0]!;
      expect(cmd).toBe('python3');
      expect((args as string[])[0]).toMatch(/scripts[\\/]activity_overlay\.py$/);
      expect((options as { env: Record<string, string> }).env.NO_AT_BRIDGE).toBe('1');
      expect(helpers[0]!.commands).toEqual(['show']);
    });

    it('should keep the border between tool calls and hide it after the idle time', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(4999);
      expect(helpers[0]!.commands).toEqual(['show']);

      vi.advanceTimersByTime(1);
      expect(helpers[0]!.commands).toEqual(['show', 'hide']);
    });

    it('should restart the idle time with every tool call', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(4000);
      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(4000);

      expect(helpers[0]!.commands).toEqual(['show']);
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('should stay visible while a long tool call is running', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      vi.advanceTimersByTime(60000);

      expect(helpers[0]!.commands).toEqual(['show']);
    });

    it('should wait for the last of several overlapping tool calls', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(10000);
      expect(helpers[0]!.commands).toEqual(['show']);

      indicator.end();
      vi.advanceTimersByTime(5000);
      expect(helpers[0]!.commands).toEqual(['show', 'hide']);
    });

    it('should show the border again after it was hidden, with the same helper', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(5000);
      indicator.begin();

      expect(helpers).toHaveLength(1);
      expect(helpers[0]!.commands).toEqual(['show', 'hide', 'show']);
    });

    it('should give up quietly when the helper fails, and say why once', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator();

      indicator.begin();
      helpers[0]!.emit('exit', 1, null);
      indicator.end();
      indicator.begin();
      indicator.end();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('python3-gi');
    });

    it('should give up quietly when python3 is missing', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator();

      indicator.begin();
      helpers[0]!.emit('error', Object.assign(new Error('spawn python3 ENOENT'), { code: 'ENOENT' }));
      indicator.begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('should start a new helper after the old one was ended by a signal', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator();

      indicator.begin();
      indicator.end();
      helpers[0]!.emit('exit', null, 'SIGTERM');
      indicator.begin();

      expect(helpers).toHaveLength(2);
      expect(helpers[1]!.commands).toEqual(['show']);
      expect(console.error).not.toHaveBeenCalled();
    });

    it('should give up when the helper crashes, instead of restarting it on every tool call', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator();

      indicator.begin();
      helpers[0]!.emit('exit', null, 'SIGABRT');
      indicator.begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('SIGABRT');
    });

    it('should name the exit code when the helper fails', () => {
      const helpers = fakeHelpers();

      new ActivityIndicator().begin();
      helpers[0]!.emit('exit', 1, null);

      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('code 1');
    });

    it('should keep tool calls working when the helper cannot even be spawned', () => {
      mockSpawn.mockImplementationOnce(() => {
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
      });
      const indicator = new ActivityIndicator();

      expect(() => indicator.begin()).not.toThrow();
      expect(() => indicator.end()).not.toThrow();
      indicator.begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('EPERM');
    });

    it('should stop the helper on dispose', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.end();
      indicator.dispose();
      vi.advanceTimersByTime(5000);

      expect(helpers[0]!.kill).toHaveBeenCalled();
      expect(helpers[0]!.commands).toEqual(['show']);
    });

    it('should not keep the server process alive', () => {
      const helpers = fakeHelpers();

      new ActivityIndicator().begin();

      expect(helpers[0]!.unref).toHaveBeenCalled();
      expect(helpers[0]!.stdin.unref).toHaveBeenCalled();
    });
  });

  describe('macOS', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    it('should start the Swift overlay helper and show the border on the first tool call', () => {
      const helpers = fakeHelpers();

      new ActivityIndicator().begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const [cmd, args] = mockSpawn.mock.calls[0]!;
      expect(cmd).toBe('swift');
      expect((args as string[])[0]).toMatch(/scripts[\\/]activity_overlay\.swift$/);
      expect(helpers[0]!.commands).toEqual(['show']);
    });

    it('should hide the border after the idle time', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(5000);

      expect(helpers[0]!.commands).toEqual(['show', 'hide']);
    });

    it('should give up quietly when Swift is missing, and point to the Command Line Tools', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator();

      indicator.begin();
      helpers[0]!.emit('exit', 1, null);
      indicator.begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('xcode-select --install');
    });

    it('should not run swift without the Command Line Tools, whose install dialog would take the focus', () => {
      fakeHelpers();
      mockExecFileSync.mockImplementationOnce(() => {
        throw new Error('xcode-select: error: unable to get active developer directory');
      });
      const indicator = new ActivityIndicator();

      indicator.begin();
      indicator.begin();

      expect(mockExecFileSync).toHaveBeenCalledWith('xcode-select', ['-p'], expect.anything());
      expect(mockSpawn).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('xcode-select --install');
    });
  });

  it('should do nothing in a Wayland session', () => {
    stubLinux('wayland');
    const indicator = new ActivityIndicator();

    indicator.begin();
    indicator.end();

    expect(mockSpawn).not.toHaveBeenCalled();
  });

  describe('Windows', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    it('should start the overlay helper in a hidden PowerShell and show the border on the first tool call', () => {
      const helpers = fakeHelpers();

      new ActivityIndicator().begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const [cmd, , options] = mockSpawn.mock.calls[0]!;
      expect(cmd).toBe('powershell');
      // Without it, Claude Desktop opens a console window for the helper
      expect((options as { windowsHide?: boolean }).windowsHide).toBe(true);
      expect(helpers[0]!.commands).toEqual(['show']);
    });

    it('should pass the helper script as a command, which no execution policy blocks', () => {
      fakeHelpers();

      new ActivityIndicator().begin();

      const args = mockSpawn.mock.calls[0]![1] as string[];
      expect(args.slice(0, -1)).toEqual(PS_FLAGS);
      expect(args).not.toContain('-File');
      expect(args[args.length - 1]).toContain('[CoDriverOverlay]::Run()');
    });

    it('should hide the border after the idle time', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator(5000);

      indicator.begin();
      indicator.end();
      vi.advanceTimersByTime(5000);

      expect(helpers[0]!.commands).toEqual(['show', 'hide']);
    });

    it('should give up quietly when the helper fails, and say why once', () => {
      const helpers = fakeHelpers();
      const indicator = new ActivityIndicator();

      indicator.begin();
      helpers[0]!.emit('exit', 1, null);
      indicator.begin();

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('PowerShell');
    });

    it('should keep tool calls working when the helper script cannot be read', () => {
      mockReadFileSync.mockImplementationOnce(() => {
        throw Object.assign(new Error('ENOENT: no such file or directory'), { code: 'ENOENT' });
      });
      const indicator = new ActivityIndicator();

      expect(() => indicator.begin()).not.toThrow();
      indicator.begin();

      expect(mockSpawn).not.toHaveBeenCalled();
      expect(console.error).toHaveBeenCalledTimes(1);
      expect(vi.mocked(console.error).mock.calls[0]![0]).toContain('ENOENT');
    });
  });

  describe('createActivityIndicator', () => {
    /** Idle time the indicator was created with */
    const idleOf = (indicator: ActivityIndicator | undefined) =>
      (indicator as unknown as { idleMs: number } | undefined)?.idleMs;

    it('should be on by default', () => {
      expect(idleOf(createActivityIndicator({}))).toBe(DEFAULT_IDLE_MS);
    });

    it.each(['off', 'OFF', '0', 'false', 'no'])('should be disabled by CODRIVER_INDICATOR=%s', (value) => {
      expect(createActivityIndicator({ CODRIVER_INDICATOR: value })).toBeUndefined();
    });

    it('should take the idle time from CODRIVER_INDICATOR_IDLE_MS', () => {
      expect(idleOf(createActivityIndicator({ CODRIVER_INDICATOR_IDLE_MS: '3000' }))).toBe(3000);
    });

    it.each(['', 'soon', '-1'])('should ignore the invalid idle time "%s"', (value) => {
      expect(idleOf(createActivityIndicator({ CODRIVER_INDICATOR_IDLE_MS: value }))).toBe(DEFAULT_IDLE_MS);
    });
  });
});
