import { describe, it, expect, vi, beforeAll, beforeEach, afterAll, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';

// Mock child_process
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

import { execFile, spawn } from 'node:child_process';
import { AppLauncher, parseDesktopEntry, scoreDesktopEntry } from '../src/modules/app-launcher.js';
import { callsOf, exitError, mockCommands, stubLinux } from './helpers/linux.js';
import type { Responder } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);
const mockSpawn = vi.mocked(spawn);

function mockExecSuccess(stdout = '') {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const cb = args.find((a, i) => typeof a === 'function' && i >= 2) as
      | ((err: Error | null, result: { stdout: string; stderr: string }) => void)
      | undefined;
    if (cb) cb(null, { stdout, stderr: '' });
    return undefined as never;
  });
}

function mockExecError(message: string) {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const cb = args.find((a, i) => typeof a === 'function' && i >= 2) as
      | ((err: Error | null) => void)
      | undefined;
    if (cb) cb(new Error(message));
    return undefined as never;
  });
}

describe('AppLauncher', () => {
  let launcher: AppLauncher;

  beforeEach(() => {
    vi.clearAllMocks();
    launcher = new AppLauncher();
  });

  describe('macOS', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('launch', () => {
      it('should launch an app via AppleScript', async () => {
        mockExecSuccess();

        const result = await launcher.launch('Safari');

        expect(result).toContain('Launched');
        expect(result).toContain('Safari');
        expect(mockExecFile).toHaveBeenCalledWith(
          'osascript',
          ['-e', expect.stringContaining('Safari')],
          expect.any(Object),
          expect.any(Function)
        );
      });

      it('should use activate command', async () => {
        mockExecSuccess();

        await launcher.launch('Finder');

        const script = (mockExecFile.mock.calls[0] as unknown[])[1] as string[];
        expect(script[1]).toContain('activate');
      });

      it('should throw on launch failure', async () => {
        mockExecError('Application not found');

        await expect(launcher.launch('NonExistent')).rejects.toThrow('Failed to launch');
      });
    });

    describe('quit', () => {
      it('should quit an app via AppleScript', async () => {
        mockExecSuccess();

        const result = await launcher.quit('Safari');

        expect(result).toContain('Quit');
        const script = (mockExecFile.mock.calls[0] as unknown[])[1] as string[];
        expect(script[1]).toContain('quit');
      });

      it('should throw on quit failure', async () => {
        mockExecError('Not running');

        await expect(launcher.quit('Safari')).rejects.toThrow('Failed to quit');
      });
    });

    describe('isRunning', () => {
      it('should return true when app is running', async () => {
        mockExecSuccess('true');

        const result = await launcher.isRunning('Finder');
        expect(result).toBe(true);
      });

      it('should return false when app is not running', async () => {
        mockExecSuccess('false');

        const result = await launcher.isRunning('NonExistent');
        expect(result).toBe(false);
      });

      it('should return false on error', async () => {
        mockExecError('Some error');

        const result = await launcher.isRunning('SomeApp');
        expect(result).toBe(false);
      });
    });

    describe('escaping', () => {
      it('should escape quotes in app names', async () => {
        mockExecSuccess();

        await launcher.launch('My "App"');

        const script = (mockExecFile.mock.calls[0] as unknown[])[1] as string[];
        expect(script[1]).toContain('My \\"App\\"');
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

    describe('launch', () => {
      it('should launch an app via PowerShell Start-Process', async () => {
        mockExecSuccess('ok');

        const result = await launcher.launch('notepad');

        expect(result).toContain('Launched');
        expect(result).toContain('notepad');
        expect(mockExecFile).toHaveBeenCalledWith(
          'powershell',
          expect.arrayContaining(['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command']),
          expect.objectContaining({ windowsHide: true }),
          expect.any(Function)
        );
      });

      it('should escape single quotes in app names for PowerShell', async () => {
        mockExecSuccess('ok');

        await launcher.launch("My'App");

        const args = mockExecFile.mock.calls[0][1] as string[];
        const script = args[args.length - 1];
        expect(script).toContain("My''App");
      });

      it('should throw on launch failure', async () => {
        mockExecError('Application not found');

        await expect(launcher.launch('NonExistent')).rejects.toThrow('Failed to launch');
      });
    });

    describe('quit', () => {
      it('should quit an app via PowerShell Stop-Process', async () => {
        mockExecSuccess();

        const result = await launcher.quit('notepad');

        expect(result).toContain('Quit');
        const args = mockExecFile.mock.calls[0][1] as string[];
        const script = args[args.length - 1];
        expect(script).toContain('Stop-Process');
        expect(script).toContain('notepad');
      });

      it('should throw on quit failure', async () => {
        mockExecError('Process not found');

        await expect(launcher.quit('notepad')).rejects.toThrow('Failed to quit');
      });
    });

    describe('isRunning', () => {
      it('should return true when process is running', async () => {
        mockExecSuccess('true');

        const result = await launcher.isRunning('notepad');
        expect(result).toBe(true);
      });

      it('should return false when process is not running', async () => {
        mockExecSuccess('false');

        const result = await launcher.isRunning('notepad');
        expect(result).toBe(false);
      });

      it('should return false on error', async () => {
        mockExecError('Some error');

        const result = await launcher.isRunning('notepad');
        expect(result).toBe(false);
      });
    });
  });

  describe('Linux (X11)', () => {
    let dataDir: string;
    const kill = vi.fn();

    const CALCULATOR = [
      '[Desktop Entry]',
      'Name=Calculator',
      'Name[de]=Taschenrechner',
      'Exec=gnome-calculator',
      'Type=Application',
      '',
      '[Desktop Action new-window]',
      'Name=New Window',
      'Exec=gnome-calculator --new-window',
    ].join('\n');

    // The launcher binary differs from the process name (firefox-bin)
    const FIREFOX = '[Desktop Entry]\nName=Firefox Web Browser\nExec=firefox %u\nStartupWMClass=firefox\nType=Application\n';

    const WMCTRL_LIST = [
      '0x04400003  0 11665  Navigator.firefox     mint Übersicht — Mozilla Firefox',
      '0x04a00003  0 13822  xfce4-terminal.Xfce4-terminal  mint Terminal',
      '0x05000003  0 20001  gnome-calculator.gnome-calculator  mint Calculator',
      '0x05000009  0 20001  gnome-calculator.gnome-calculator  mint Preferences',
      '',
    ].join('\n');

    /** Let the process started via spawn exit with a code, or fail to start */
    function mockSpawnOutcome(outcome: { exit?: number; signal?: string; error?: Error } = { exit: 0 }) {
      mockSpawn.mockImplementation((() => {
        const child = Object.assign(new EventEmitter(), { unref: vi.fn() });
        queueMicrotask(() => {
          if (outcome.error) {
            child.emit('error', outcome.error);
          } else {
            child.emit('spawn');
            child.emit('exit', outcome.signal ? null : outcome.exit ?? 0, outcome.signal ?? null);
          }
        });
        return child;
      }) as never);
    }

    /** pgrep finds the given PIDs, wmctrl lists WMCTRL_LIST and accepts close requests */
    function mockProcesses(pids: number[], overrides: Record<string, Responder> = {}) {
      mockCommands(mockExecFile, {
        pgrep: pids.length > 0 ? `${pids.join('\n')}\n` : exitError(1),
        wmctrl: (args) => (args[0] === '-l' ? WMCTRL_LIST : ''),
        ...overrides,
      });
    }

    beforeAll(() => {
      dataDir = mkdtempSync(join(tmpdir(), 'codriver-apps-'));
      const user = join(dataDir, 'home', 'applications');
      const system = join(dataDir, 'system', 'applications');
      mkdirSync(user, { recursive: true });
      mkdirSync(system, { recursive: true });
      writeFileSync(join(system, 'org.gnome.Calculator.desktop'), CALCULATOR);
      writeFileSync(join(system, 'firefox.desktop'), FIREFOX);
      writeFileSync(join(system, 'hidden.desktop'), '[Desktop Entry]\nName=Hidden Tool\nExec=hidden-tool\nHidden=true\n');
      // A user entry overrides the system one with the same ID
      writeFileSync(join(system, 'editor.desktop'), '[Desktop Entry]\nName=System Editor\nExec=system-editor\n');
      writeFileSync(join(user, 'editor.desktop'), '[Desktop Entry]\nName=My Editor\nExec=my-editor\n');
    });

    afterAll(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    beforeEach(() => {
      stubLinux('x11', { kill });
      process.env.XDG_DATA_HOME = join(dataDir, 'home');
      process.env.XDG_DATA_DIRS = [join(dataDir, 'system'), join(dataDir, 'missing')].join(delimiter);
      mockSpawnOutcome();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('launch', () => {
      it('should launch an app by its menu name via gtk-launch', async () => {
        const result = await launcher.launch('Calculator');

        expect(result).toBe('Launched: Calculator');
        expect(mockSpawn).toHaveBeenCalledWith(
          'gtk-launch',
          ['org.gnome.Calculator'],
          { detached: true, stdio: 'ignore', timeout: 15000 }
        );
      });

      it('should resolve translated names, executables and desktop IDs', async () => {
        for (const name of ['taschenrechner', 'gnome-calculator', 'org.gnome.Calculator', 'CALCULATOR']) {
          mockSpawn.mockClear();
          await launcher.launch(name);
          expect(mockSpawn.mock.calls[0]![1]).toEqual(['org.gnome.Calculator']);
        }
      });

      it('should match the start of a name', async () => {
        await launcher.launch('Firefox');

        expect(mockSpawn.mock.calls[0]![1]).toEqual(['firefox']);
      });

      it('should prefer the user entry over a system entry with the same ID', async () => {
        await launcher.launch('My Editor');
        expect(mockSpawn.mock.calls[0]![1]).toEqual(['editor']);

        mockSpawn.mockClear();
        // The overridden system entry is gone, so its name is started as a plain executable
        await launcher.launch('System Editor');
        expect(mockSpawn.mock.calls[0]![0]).toBe('System Editor');
      });

      it('should not leave pipes open that keep the call waiting for the app to exit', async () => {
        await launcher.launch('Calculator');

        expect(mockSpawn.mock.calls[0]![2]).toMatchObject({ detached: true, stdio: 'ignore' });
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should wait for gtk-launch to exit instead of detaching from it', async () => {
        await launcher.launch('Calculator');

        // An unref'd child does not keep the event loop alive, so its exit could go unnoticed
        const child = mockSpawn.mock.results[0]!.value as { unref: ReturnType<typeof vi.fn> };
        expect(child.unref).not.toHaveBeenCalled();
      });

      it('should start an executable directly when no desktop entry matches', async () => {
        const result = await launcher.launch('xeyes');

        expect(result).toBe('Launched: xeyes');
        expect(mockSpawn).toHaveBeenCalledWith('xeyes', [], { detached: true, stdio: 'ignore' });
        // The application runs on; the server must not wait for it
        const child = mockSpawn.mock.results[0]!.value as { unref: ReturnType<typeof vi.fn> };
        expect(child.unref).toHaveBeenCalled();
      });

      it('should ignore hidden desktop entries', async () => {
        await launcher.launch('Hidden Tool');

        expect(mockSpawn.mock.calls[0]![0]).toBe('Hidden Tool');
      });

      it('should throw when neither an entry nor an executable exists', async () => {
        mockSpawnOutcome({ error: exitError('ENOENT') });

        await expect(launcher.launch('NonExistent')).rejects.toThrow(
          'Failed to launch "NonExistent": no application with that name found'
        );
      });

      it('should throw when gtk-launch fails', async () => {
        mockSpawnOutcome({ exit: 2 });

        await expect(launcher.launch('Calculator')).rejects.toThrow('gtk-launch exited with code 2');
      });

      it('should give up on a gtk-launch that does not hand over', async () => {
        // spawn kills the launcher after its timeout
        mockSpawnOutcome({ signal: 'SIGTERM' });

        await expect(launcher.launch('Calculator')).rejects.toThrow('gtk-launch did not finish within 15s');
      });

      it('should say how to install a missing gtk-launch', async () => {
        mockSpawnOutcome({ error: exitError('ENOENT') });

        await expect(launcher.launch('Calculator')).rejects.toThrow('sudo apt install libgtk-3-bin');
      });

      it('should reject Wayland sessions without starting anything', async () => {
        stubLinux('wayland');

        await expect(launcher.launch('Calculator')).rejects.toThrow('does not support Wayland');
        expect(mockSpawn).not.toHaveBeenCalled();
      });
    });

    describe('isRunning', () => {
      it('should return true when pgrep finds the process', async () => {
        mockProcesses([13822]);

        await expect(launcher.isRunning('xfce4-terminal')).resolves.toBe(true);
      });

      it('should return false when nothing matches', async () => {
        mockProcesses([]);

        await expect(launcher.isRunning('NonExistent')).resolves.toBe(false);
      });

      it('should look for the executable of the desktop entry, case-insensitively', async () => {
        mockProcesses([20001]);

        await launcher.isRunning('Calculator');

        const [args] = callsOf(mockExecFile, 'pgrep');
        expect(args!.slice(0, 3)).toEqual(['-x', '-i', '--']);
        expect(args![3]).toContain('gnome-calculato');
      });

      it('should cut names to the 15 characters the kernel keeps and escape regex characters', async () => {
        mockProcesses([]);

        await launcher.isRunning('xfce4-display-settings');
        expect(callsOf(mockExecFile, 'pgrep')[0]![3]).toBe('(xfce4-display-s)');

        mockExecFile.mockClear();
        await launcher.isRunning('notepad++');
        expect(callsOf(mockExecFile, 'pgrep')[0]![3]).toBe('(notepad\\+\\+)');
      });

      it('should find an app by its window class when its process is named differently', async () => {
        // firefox runs as firefox-bin, so pgrep for "firefox" finds nothing
        mockProcesses([]);

        await expect(launcher.isRunning('Firefox')).resolves.toBe(true);
      });

      it('should return false when the lookup fails', async () => {
        mockProcesses([], { pgrep: exitError(3) });

        await expect(launcher.isRunning('firefox')).resolves.toBe(false);
      });

      it('should reject Wayland sessions instead of claiming the app is not running', async () => {
        stubLinux('wayland');
        mockProcesses([13822]);

        await expect(launcher.isRunning('xfce4-terminal')).rejects.toThrow('does not support Wayland');
        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });

    describe('quit', () => {
      it('should close every window of the app via wmctrl', async () => {
        mockProcesses([20001]);

        const result = await launcher.quit('Calculator');

        expect(result).toBe('Quit: Calculator');
        expect(callsOf(mockExecFile, 'wmctrl').filter((args) => args[0] !== '-l')).toEqual([
          ['-i', '-c', '0x5000003'],
          ['-i', '-c', '0x5000009'],
        ]);
        expect(kill).not.toHaveBeenCalled();
      });

      it('should close windows found by class only', async () => {
        mockProcesses([]);

        await launcher.quit('Firefox');

        expect(callsOf(mockExecFile, 'wmctrl')).toContainEqual(['-i', '-c', '0x4400003']);
      });

      it('should send SIGTERM to processes without a window', async () => {
        mockProcesses([4242, 4243]);

        await launcher.quit('some-daemon');

        expect(kill.mock.calls).toEqual([[4242, 'SIGTERM'], [4243, 'SIGTERM']]);
        expect(callsOf(mockExecFile, 'wmctrl')).toEqual([['-l', '-p', '-x']]);
      });

      it('should never signal the server itself', async () => {
        mockProcesses([4242, process.pid]);

        await launcher.quit('node');

        expect(kill.mock.calls).toEqual([[4242, 'SIGTERM']]);
      });

      it('should throw when the app is not running', async () => {
        mockProcesses([]);

        await expect(launcher.quit('NonExistent')).rejects.toThrow(
          'Failed to quit "NonExistent": no running process found'
        );
        expect(kill).not.toHaveBeenCalled();
      });

      it('should say how to install a missing tool', async () => {
        mockProcesses([20001], { wmctrl: exitError('ENOENT') });

        await expect(launcher.quit('Calculator')).rejects.toThrow('wmctrl is not installed');
      });

      it('should reject Wayland sessions', async () => {
        stubLinux('wayland', { kill });
        mockProcesses([20001]);

        await expect(launcher.quit('Calculator')).rejects.toThrow('does not support Wayland');
        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });

    describe('parseDesktopEntry', () => {
      it('should read names, executable and window class from the main group only', () => {
        expect(parseDesktopEntry('org.gnome.Calculator', CALCULATOR)).toEqual({
          id: 'org.gnome.Calculator',
          names: ['Calculator', 'Taschenrechner'],
          binary: 'gnome-calculator',
          wmClass: '',
          noDisplay: false,
        });
        expect(parseDesktopEntry('firefox', FIREFOX)!.wmClass).toBe('firefox');
      });

      it('should find the executable behind paths, env prefixes and flatpak', () => {
        const binary = (exec: string) => parseDesktopEntry('x', `[Desktop Entry]\nName=X\nExec=${exec}\n`)!.binary;

        expect(binary('/opt/google/chrome/google-chrome %U')).toBe('google-chrome');
        expect(binary('"/usr/bin/gimp-2.10" %U')).toBe('gimp-2.10');
        expect(binary('env LANG=C xed %U')).toBe('xed');
        expect(binary('/usr/bin/flatpak run --branch=stable --command=xed org.x.editor @@u %U @@')).toBe('xed');
      });

      it('should reject entries that cannot be launched', () => {
        expect(parseDesktopEntry('a', '[Desktop Entry]\nName=A\nExec=a\nHidden=true\n')).toBeNull();
        expect(parseDesktopEntry('b', '[Desktop Entry]\nName=B\nType=Link\nURL=https://example.com\n')).toBeNull();
        expect(parseDesktopEntry('c', '[Desktop Entry]\nName=C\n')).toBeNull();
      });
    });

    describe('scoreDesktopEntry', () => {
      const entry = parseDesktopEntry('org.gnome.Calculator', CALCULATOR)!;

      it('should rank exact matches above partial ones', () => {
        const id = scoreDesktopEntry(entry, 'org.gnome.calculator');
        const name = scoreDesktopEntry(entry, 'Calculator');
        const binary = scoreDesktopEntry(entry, 'gnome-calculator');
        const prefix = scoreDesktopEntry(entry, 'Calc');
        const part = scoreDesktopEntry(entry, 'rechner');

        expect(id).toBeGreaterThan(name);
        expect(name).toBeGreaterThan(binary);
        expect(binary).toBeGreaterThan(prefix);
        expect(prefix).toBeGreaterThan(part);
        expect(part).toBeGreaterThan(0);
      });

      it('should not match unrelated or empty names', () => {
        expect(scoreDesktopEntry(entry, 'firefox')).toBe(0);
        expect(scoreDesktopEntry(entry, '  ')).toBe(0);
      });

      it('should rank entries hidden from the menu below visible ones', () => {
        const hidden = { ...entry, noDisplay: true };

        expect(scoreDesktopEntry(hidden, 'Calculator')).toBeLessThan(scoreDesktopEntry(entry, 'Calculator'));
        expect(scoreDesktopEntry(hidden, 'Calculator')).toBeGreaterThan(0);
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

    it('should throw for launch on unsupported platform', async () => {
      await expect(launcher.launch('app')).rejects.toThrow('not implemented');
    });

    it('should throw for quit on unsupported platform', async () => {
      await expect(launcher.quit('app')).rejects.toThrow('not implemented');
    });

    it('should return false for isRunning on unsupported platform', async () => {
      const result = await launcher.isRunning('app');
      expect(result).toBe(false);
    });
  });
});
