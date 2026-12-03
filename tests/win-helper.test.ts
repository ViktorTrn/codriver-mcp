import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

vi.mock('node:child_process', () => ({
  spawn: vi.fn(),
}));

import { spawn } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { WinHelper } from '../src/modules/win-helper.js';
import { PS_FLAGS, PS_UTF8_OUTPUT } from '../src/modules/powershell.js';

const mockSpawn = vi.mocked(spawn);

/** Stand-in for the PowerShell running the helper: records commands, answers on demand */
class FakeHelper extends EventEmitter {
  stdin = { write: vi.fn(), on: vi.fn(), unref: vi.fn() };
  stdout = new PassThrough();
  stderr = new PassThrough();
  unref = vi.fn();
  kill = vi.fn(() => {
    this.emit('exit', null, 'SIGTERM');
    return true;
  });

  get commands(): string[] {
    return this.stdin.write.mock.calls.map((call) => String(call[0]).trim());
  }

  answer(line: string): void {
    this.stdout.write(`${line}\n`);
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

/** Wait until the helper at that index has received exactly these commands */
async function received(helpers: FakeHelper[], index: number, commands: string[]): Promise<void> {
  await vi.waitFor(() => expect(helpers[index]?.commands).toEqual(commands));
}

/** Wait for the helper at that index to be started, then report it ready */
async function ready(helpers: FakeHelper[], index = 0): Promise<FakeHelper> {
  await vi.waitFor(() => expect(helpers[index]).toBeDefined());
  helpers[index]!.answer('ready');
  return helpers[index]!;
}

const b64 = (text: string) => Buffer.from(text, 'utf8').toString('base64');

describe('WinHelper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'win32' });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('starting', () => {
    it('should run the C# helper in one hidden PowerShell, compiled from scripts/win_helper.cs', async () => {
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const first = win.request('monitors');
      await ready(helpers);
      await received(helpers, 0, ['monitors']);
      helpers[0]!.answer('ok []');
      await first;
      const second = win.request('active');
      await received(helpers, 0, ['monitors', 'active']);
      helpers[0]!.answer('ok null');
      await second;

      expect(mockSpawn).toHaveBeenCalledTimes(1);
      const [command, args, options] = mockSpawn.mock.calls[0]!;
      expect(command).toBe('powershell');
      expect((args as string[]).slice(0, -1)).toEqual(PS_FLAGS);
      const bootstrap = (args as string[]).at(-1)!;
      // The C# is read from the file by a short command: no script file runs, so no
      // execution policy applies, and the command line stays short
      expect(bootstrap).toMatch(/ReadAllText\('[^']*scripts[\\/]win_helper\.cs'\)/);
      expect(bootstrap).toContain('[CoDriverWinHelper]::Run()');
      // Windows PowerShell 5.1 would write start errors in the OEM code page, umlauts garbled
      expect(bootstrap.startsWith(PS_UTF8_OUTPUT)).toBe(true);
      expect(options).toEqual(expect.objectContaining({ windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] }));
    });

    it('should write the first command only once the helper is ready', async () => {
      const helpers = fakeHelpers();

      const done = new WinHelper().request('windows');
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(helpers[0]!.commands).toEqual([]);

      helpers[0]!.answer('ready');
      await received(helpers, 0, ['windows']);
      helpers[0]!.answer('ok []');
      await expect(done).resolves.toBe('[]');
    });

    it('should ignore whatever PowerShell prints before the helper is ready', async () => {
      const helpers = fakeHelpers();

      const done = new WinHelper().request('active');
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      helpers[0]!.answer('WARNING: something from Add-Type');
      helpers[0]!.answer('ready');
      await received(helpers, 0, ['active']);
      helpers[0]!.answer('ok null');

      await expect(done).resolves.toBe('null');
    });

    it('should name the error output when the helper ends before it is ready', async () => {
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const failing = win.request('windows');
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      helpers[0]!.stderr.write('Add-Type : c:\\Temp\\x.cs(12) : ; expected\r\n    + CategoryInfo : InvalidData\r\n');
      await new Promise((resolve) => setTimeout(resolve, 10));
      helpers[0]!.emit('exit', 1, null);

      await expect(failing).rejects.toThrow(/could not start its Windows helper.*; expected/);

      // The next call tries again
      const next = win.request('windows');
      await ready(helpers, 1);
      await received(helpers, 1, ['windows']);
      helpers[1]!.answer('ok []');
      await expect(next).resolves.toBe('[]');
    });

    it('should give up on a helper that never gets ready', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();

      const outcome = new WinHelper().request('windows').then(() => null, (error: Error) => error);
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(60_000);

      expect((await outcome)?.message).toContain('did not get ready');
      expect(helpers[0]!.kill).toHaveBeenCalled();
    });

    it('should fail when PowerShell cannot be started at all', async () => {
      const helpers = fakeHelpers();

      const failing = new WinHelper().request('windows');
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      helpers[0]!.emit('error', Object.assign(new Error('spawn powershell ENOENT'), { code: 'ENOENT' }));

      await expect(failing).rejects.toThrow('ENOENT');
    });

    it('should try again after spawn itself threw, as it does for EPERM', async () => {
      const helpers = fakeHelpers();
      mockSpawn.mockImplementationOnce(() => {
        throw Object.assign(new Error('spawn EPERM'), { code: 'EPERM' });
      });
      const win = new WinHelper();

      await expect(win.request('windows')).rejects.toThrow('EPERM');

      const next = win.request('windows');
      await ready(helpers, 0);
      await received(helpers, 0, ['windows']);
      helpers[0]!.answer('ok []');
      await expect(next).resolves.toBe('[]');
    });

    describe('wake', () => {
      it('should start the helper in the background when none runs', async () => {
        fakeHelpers();
        const win = new WinHelper();

        win.wake();
        win.wake(); // already starting

        expect(mockSpawn).toHaveBeenCalledTimes(1);
      });

      // The pause is measured with performance.now(), which a wall clock set back cannot stretch
      const fakeClock = () =>
        vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] });

      it('should start at most once in 30 s after a failed start, unlike a real command', async () => {
        fakeClock();
        const helpers = fakeHelpers();
        const win = new WinHelper();

        win.wake();
        helpers[0]!.emit('exit', 1, null);
        await vi.advanceTimersByTimeAsync(10);
        win.wake();
        expect(mockSpawn).toHaveBeenCalledTimes(1);

        await vi.advanceTimersByTimeAsync(30_000);
        win.wake();
        expect(mockSpawn).toHaveBeenCalledTimes(2);

        // A command the user asked for tries at once
        helpers[1]!.emit('exit', 1, null);
        await vi.advanceTimersByTimeAsync(10);
        void win.request('windows').catch(() => {});
        await vi.advanceTimersByTimeAsync(10);
        expect(mockSpawn).toHaveBeenCalledTimes(3);
      });

      it('should not restart on every input a helper that keeps getting ended after its start', async () => {
        fakeClock();
        const helpers = fakeHelpers();
        const win = new WinHelper();

        win.wake();
        helpers[0]!.answer('ready');
        await vi.advanceTimersByTimeAsync(10);
        expect(win.isIdle()).toBe(true);
        helpers[0]!.emit('exit', 1, null); // antivirus ends it

        win.wake();
        expect(mockSpawn).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(30_000);
        win.wake();
        expect(mockSpawn).toHaveBeenCalledTimes(2);
      });
    });

    describe('isIdle', () => {
      it('should be idle only while the helper is ready and no command is queued or running', async () => {
        const helpers = fakeHelpers();
        const win = new WinHelper();
        expect(win.isIdle()).toBe(false);

        const done = win.request('windows');
        await vi.waitFor(() => expect(helpers).toHaveLength(1));
        expect(win.isIdle()).toBe(false); // starting
        await ready(helpers);
        await received(helpers, 0, ['windows']);
        expect(win.isIdle()).toBe(false); // running
        helpers[0]!.answer('ok []');
        await done;

        expect(win.isIdle()).toBe(true);
      });

      it('should not be idle after the helper ended', async () => {
        const helpers = fakeHelpers();
        const win = new WinHelper();
        win.prepare();
        await ready(helpers);
        await vi.waitFor(() => expect(win.isIdle()).toBe(true));

        helpers[0]!.emit('exit', 1, null);

        expect(win.isIdle()).toBe(false);
      });
    });

    describe('prepare', () => {
      it('should start the helper in the background at server start', async () => {
        const helpers = fakeHelpers();
        const win = new WinHelper();

        win.prepare();
        expect(mockSpawn).toHaveBeenCalledTimes(1);

        // The first real command uses the same helper
        const done = win.request('active');
        await ready(helpers);
        await received(helpers, 0, ['active']);
        helpers[0]!.answer('ok null');
        await done;
        expect(mockSpawn).toHaveBeenCalledTimes(1);
      });

      it('should swallow a failed start, the first real call reports it', async () => {
        const helpers = fakeHelpers();

        expect(() => new WinHelper().prepare()).not.toThrow();
        helpers[0]!.emit('exit', 1, null);
        await new Promise((resolve) => setTimeout(resolve, 10));
      });

      it.each(['darwin', 'linux'])('should do nothing on %s', (platform) => {
        vi.stubGlobal('process', { ...process, platform });

        new WinHelper().prepare();

        expect(mockSpawn).not.toHaveBeenCalled();
      });
    });
  });

  describe('request', () => {
    it('should resolve with what follows "ok"', async () => {
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const listed = win.request('windows');
      await ready(helpers);
      await received(helpers, 0, ['windows']);
      helpers[0]!.answer('ok [{"title":"Rechner"}]');
      await expect(listed).resolves.toBe('[{"title":"Rechner"}]');

      const bare = win.request('active');
      await received(helpers, 0, ['windows', 'active']);
      helpers[0]!.answer('ok');
      await expect(bare).resolves.toBe('');
    });

    it('should send arguments base64 encoded, so any text survives', async () => {
      const helpers = fakeHelpers();
      const title = 'Mail — Posteingang "neu"\nzwei Zeilen, Viktor’s';

      const done = new WinHelper().request('focus', [title]);
      await ready(helpers);
      await received(helpers, 0, [`focus ${b64(title)}`]);
      helpers[0]!.answer('ok focused');

      await expect(done).resolves.toBe('focused');
    });

    it('should keep empty arguments in their place', async () => {
      const helpers = fakeHelpers();

      const done = new WinHelper().request('capture', ['C:\\Temp\\shot.png', '']);
      await ready(helpers);
      await vi.waitFor(() => expect(helpers[0]!.stdin.write).toHaveBeenCalled());
      expect(helpers[0]!.stdin.write).toHaveBeenCalledWith(`capture ${b64('C:\\Temp\\shot.png')} \n`);
      helpers[0]!.answer('ok captured');
      await done;
    });

    it('should ignore stray lines that are no answer, so answers never shift to the next command', async () => {
      const helpers = fakeHelpers();

      const done = new WinHelper().request('uia', ['', '3']);
      await ready(helpers);
      await vi.waitFor(() => expect(helpers[0]!.commands).toHaveLength(1));
      helpers[0]!.answer('some line a native component printed');
      helpers[0]!.answer('ok []');

      await expect(done).resolves.toBe('[]');
    });

    it('should reject with the reason the helper gives', async () => {
      const helpers = fakeHelpers();

      const done = new WinHelper().request('teleport');
      await ready(helpers);
      await received(helpers, 0, ['teleport']);
      helpers[0]!.answer('error unknown command teleport');

      await expect(done).rejects.toThrow('unknown command teleport');
    });

    it('should send the next command only after the previous one is answered', async () => {
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const first = win.request('windows');
      const second = win.request('monitors');
      await ready(helpers);
      await received(helpers, 0, ['windows']);

      helpers[0]!.answer('ok []');
      await expect(first).resolves.toBe('[]');
      await received(helpers, 0, ['windows', 'monitors']);
      helpers[0]!.answer('ok [1]');

      await expect(second).resolves.toBe('[1]');
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('should start a command\'s timeout only when it is written, not while it waits its turn', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const slow = win.request('uia', ['', '10'], 60_000);
      const quick = win.request('active', [], 1_000);
      await ready(helpers);
      await received(helpers, 0, [`uia  ${b64('10')}`]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(helpers[0]!.kill).not.toHaveBeenCalled();

      helpers[0]!.answer('ok []');
      await slow;
      await received(helpers, 0, [`uia  ${b64('10')}`, 'active']);
      helpers[0]!.answer('ok null');
      await expect(quick).resolves.toBe('null');
    });

    it('should give up on a helper that does not answer, and start a new one for the next command', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const outcome = win.request('windows', [], 15_000).then(() => null, (error: Error) => error);
      await ready(helpers);
      await received(helpers, 0, ['windows']);
      await vi.advanceTimersByTimeAsync(15_000);
      vi.useRealTimers();

      expect((await outcome)?.message).toContain('did not answer "windows"');
      expect(helpers[0]!.kill).toHaveBeenCalled();

      const next = win.request('active');
      await ready(helpers, 1);
      await received(helpers, 1, ['active']);
      helpers[1]!.answer('ok null');
      await expect(next).resolves.toBe('null');
    });

    it('should ignore a late answer from a helper that was already given up', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const stuck = win.request('windows', [], 15_000).catch(() => {});
      await ready(helpers);
      await received(helpers, 0, ['windows']);
      await vi.advanceTimersByTimeAsync(15_000);
      vi.useRealTimers();
      await stuck;

      const next = win.request('monitors');
      await ready(helpers, 1);
      await received(helpers, 1, ['monitors']);
      helpers[0]!.answer('ok [{"late":true}]'); // the old helper's answer arrives late
      await new Promise((resolve) => setTimeout(resolve, 20));
      helpers[1]!.answer('ok []');

      await expect(next).resolves.toBe('[]');
    });

    it('should fail the running command when the helper ends, and start a new one next time', async () => {
      const helpers = fakeHelpers();
      const win = new WinHelper();

      const lost = win.request('uia', ['', '3']);
      await ready(helpers);
      await vi.waitFor(() => expect(helpers[0]!.commands).toHaveLength(1));
      helpers[0]!.emit('exit', 3221225477, null);
      await expect(lost).rejects.toThrow('Windows helper ended (code 3221225477)');

      const next = win.request('active');
      await ready(helpers, 1);
      await received(helpers, 1, ['active']);
      helpers[1]!.answer('ok null');
      await expect(next).resolves.toBe('null');
    });

    it('should not keep the server alive', async () => {
      const helpers = fakeHelpers();

      const done = new WinHelper().request('active');
      await ready(helpers);
      await received(helpers, 0, ['active']);
      helpers[0]!.answer('ok null');
      await done;

      expect(helpers[0]!.unref).toHaveBeenCalled();
      expect(helpers[0]!.stdin.unref).toHaveBeenCalled();
    });
  });
});

describe('scripts/win_helper.cs', () => {
  const source = readFileSync(fileURLToPath(new URL('../scripts/win_helper.cs', import.meta.url)), 'utf8');

  /** One method of the source, from its signature to its closing brace at class level */
  // Line ends may be CRLF: git checks the file out so on Windows (core.autocrlf), as in CI
  function method(signature: string): string {
    const start = source.indexOf(signature);
    if (start < 0) return '';
    const end = /\r?\n {4}\}\r?\n/.exec(source.slice(start));
    return end ? source.slice(start, start + end.index + end[0].length) : '';
  }

  // Each command keeps the DPI awareness of the per-call PowerShell script it replaces
  it.each(['windows', 'active', 'focus', 'uia', 'frame'])('should run %s DPI-unaware, like a fresh powershell.exe', (command) => {
    expect(source).toMatch(new RegExp(`case "${command}":\\s*Unaware\\(\\);`));
  });

  it.each(['monitors', 'capture'])('should run %s per-monitor DPI aware, like the former capture', (command) => {
    expect(source).toMatch(new RegExp(`case "${command}":\\s*PerMonitorAware\\(\\);`));
  });

  // A screen screenshot's pixels are physical, and so are the clicks converted from them
  it('should put the cursor per-monitor DPI aware, in the coordinates of the screenshots', () => {
    expect(source).toMatch(/case "move":\s*PerMonitorAware\(\);/);
  });

  // robotjs pressed without releasing, so Windows marked every character after the first as an
  // auto-repeat; checked live with a test window, this only checks that both events are sent
  // A dialog's owner: the window it belongs to, which expectWindow likely names. Through the
  // owner chain: GetAncestor(GA_ROOTOWNER) returned an owned WinForms form itself (measured),
  // since it follows owners of WS_POPUP windows only
  it('should name the window the active one belongs to, through the owner chain', () => {
    expect(source).toMatch(/GetWindow\(owner, GW_OWNER\)/);
    expect(source).toMatch(/Owners\(foreground\)/);
    expect(source).toMatch(/\\"owner\\":/);
    expect(source).not.toMatch(/extern IntPtr GetAncestor/);
  });

  // An MCP client's default environment has 12 variables on Windows; AutoCAD MEP started with it
  // crashed its licensing agent (measured). Programs get the user's environment, not inherited
  it('should build the environment of a Start menu launch, without inheriting its own', () => {
    expect(source).toMatch(/case "environment":/);
    expect(source).toMatch(/CreateEnvironmentBlock\(out block, token, false\)/);
  });

  // A ref click looks the window up in the window list by this ID to follow a move; the list
  // gives a window its handle as (int)hWnd
  it('should give the tree\'s root the handle the window list has as the window\'s ID', () => {
    expect(source).toMatch(/handle = root\.Current\.NativeWindowHandle;/);
    expect(source).toMatch(/"\{\\"windowId\\":" \+ handle\.ToString/);
    expect(source).toMatch(/hWnd == foreground \? "true" : "false", \(int\)hWnd\)/);
  });

  // A ref click must not go to the place of a window that is minimized or on another virtual
  // desktop: both stay in the window list, with IsWindowVisible true
  it('should not give a frame for a window that is gone, minimized or cloaked', () => {
    const frame = method('static string Frame(');
    expect(frame).toMatch(/!IsWindow\(hWnd\)/);
    expect(frame).toMatch(/IsIconic\(hWnd\)/);
    expect(frame).toMatch(/IsCloaked\(hWnd\)/);
    expect(method('static bool IsCloaked(')).toMatch(/DwmGetWindowAttribute\(hWnd, DWMWA_CLOAKED/);
  });

  // Windows 11 names the current virtual desktop in the registry, and the value changes after the
  // last window of the desktop left behind is cloaked (measured on Win-Dev). desktop_key reads where
  // it stands before the switch and waits until the registry names the desktop it goes to, by its
  // ID: a desktop added or removed during the wait shifts the positions
  it('should read the current virtual desktop from the registry and wait until it names the target', () => {
    expect(source).toMatch(/case "beforeswitch":/);
    expect(source).toMatch(/case "awaitdesktop":/);
    expect(source).toMatch(/@"Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\VirtualDesktops"/);
    const current = method('static int CurrentDesktop(');
    expect(current).toMatch(/GetValue\("VirtualDesktopIDs"\)/);
    expect(current).toMatch(/GetValue\("CurrentVirtualDesktop"\)/);
    expect(current).toMatch(/current\.Length != 16/);
    expect(current).toMatch(/list\.Length % 16 != 0/);
    expect(current).toMatch(/BitConverter\.ToString\(list, i \* 16, 16\)/);
    const before = method('static string BeforeSwitch(');
    expect(before).toMatch(/"desktop " \+ index/);
    expect(before).toMatch(/string\.Join\(",", ids\)/);
    expect(before).toMatch(/"windows " \+ ShownWindows\(\)/);
    const wait = method('static string AwaitDesktop(');
    expect(wait).toMatch(/index >= 0 && ids\[index\] == target/);
    expect(wait).toMatch(/"switched "/);
    expect(wait).toMatch(/"timeout \{0\} \{1\}", index, ids\.Length/);
    expect(wait).toMatch(/Thread\.Sleep\(25\)/);
    // The target is the last check before the timeout: a switch that ends at the deadline counts
    expect(wait.indexOf('"switched "')).toBeLessThan(wait.indexOf('"timeout'));
  });

  // Where the registry does not say (Windows 10 keeps the current desktop per session elsewhere),
  // desktop_key lists the windows on screen before the switch and waits for one of them to be cloaked
  it('should list the windows on screen and wait until one of them is cloaked', () => {
    expect(source).not.toMatch(/case "shown":/);
    expect(source).toMatch(/case "awaitcloak":/);
    expect(method('static string ShownWindows(')).toMatch(/IsWindowVisible\(hWnd\) && !IsIconic\(hWnd\) && !IsCloaked\(hWnd\)/);
    const wait = method('static string AwaitCloak(');
    expect(wait).toMatch(/IsWindow\(hWnd\) && IsCloaked\(hWnd\)/);
    expect(wait).toMatch(/"cloaked "/);
    expect(wait).toMatch(/return "timeout"/);
  });

  it('should press and release every typed character', () => {
    expect(source).toMatch(/UnicodeKey\([^)]*false\)/);
    expect(source).toMatch(/UnicodeKey\([^)]*true\)/);
    expect(source).toMatch(/KEYEVENTF_UNICODE \| KEYEVENTF_KEYUP/);
  });
});
