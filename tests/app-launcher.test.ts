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

// Linux looks processes up in /proc; those reads are answered from a table (see mockProc),
// everything else, such as the desktop entry fixtures, goes to the real file system
vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, readFile: vi.fn(actual.readFile), readlink: vi.fn(actual.readlink) };
});

// Windows asks the C# helper for the user's environment; its own tests are in win-helper.test.ts
vi.mock('../src/modules/win-helper.js', () => ({
  winHelper: { request: vi.fn() },
}));

import { execFile, spawn } from 'node:child_process';
import { readFile, readlink } from 'node:fs/promises';
import { AppLauncher, parseDesktopEntry, pickShortcut, scoreDesktopEntry } from '../src/modules/app-launcher.js';
import { winHelper } from '../src/modules/win-helper.js';
import { callsOf, exitError, mockCommands, stubLinux } from './helpers/linux.js';
import type { Responder } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);
const mockSpawn = vi.mocked(spawn);
const mockReadFile = vi.mocked(readFile);
const mockReadlink = vi.mocked(readlink);
const actualFs = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');

/** A process as /proc describes it: kernel name (15 characters at most), arguments, executable */
interface Proc {
  comm: string;
  argv: string[];
  exe?: string;
}

/** Answer reads of /proc/<pid>/{comm,cmdline,exe} from a table; unknown PIDs do not exist */
function mockProc(table: Record<number, Proc>) {
  mockReadFile.mockImplementation((async (path: unknown, ...rest: unknown[]) => {
    const match = /^\/proc\/(\d+)\/(comm|cmdline)$/.exec(String(path));
    if (!match) return (actualFs.readFile as (...args: unknown[]) => unknown)(path, ...rest);
    const proc = table[Number(match[1])];
    if (!proc) throw new Error('ENOENT');
    return match[2] === 'comm' ? `${proc.comm}\n` : `${proc.argv.join('\0')}\0`;
  }) as never);
  mockReadlink.mockImplementation((async (path: unknown) => {
    const match = /^\/proc\/(\d+)\/exe$/.exec(String(path));
    const exe = match ? table[Number(match[1])]?.exe : undefined;
    if (!exe) throw new Error('EACCES');
    return exe;
  }) as never);
}

function mockExecSuccess(stdout = '') {
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const cb = args.find((a, i) => typeof a === 'function' && i >= 2) as
      | ((err: Error | null, result: { stdout: string; stderr: string }) => void)
      | undefined;
    if (cb) cb(null, { stdout, stderr: '' });
    return undefined as never;
  });
}

/** Answer the PowerShell calls in order with these outputs */
function mockExecSequence(outputs: string[]) {
  let call = 0;
  mockExecFile.mockImplementation((...args: unknown[]) => {
    const cb = args.find((a, i) => typeof a === 'function' && i >= 2) as
      | ((err: Error | null, result: { stdout: string; stderr: string }) => void)
      | undefined;
    if (cb) cb(null, { stdout: outputs[call++] ?? '', stderr: '' });
    return undefined as never;
  });
}

/** The script of the n-th PowerShell call */
function scriptOf(n: number): string {
  const args = mockExecFile.mock.calls[n]![1] as string[];
  return args[args.length - 1]!;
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
    const USER_ENV = { SystemRoot: 'C:\\Windows', ProgramData: 'C:\\ProgramData', Path: 'C:\\Windows\\system32' };
    const MEP = 'C:\\ProgramData\\Microsoft\\Windows\\Start Menu\\Programs\\AutoCAD MEP 2027 - Deutsch (German)';
    // Start menu entries of AutoCAD 2027 and AutoCAD MEP 2027 on Win-Dev, abridged
    const SHORTCUTS = [
      { name: 'AutoCAD-Einstellungen auf Vorgabe zurücksetzen', path: 'C:\\SM\\AutoCAD 2027\\AutoCAD-Einstellungen auf Vorgabe zurücksetzen.lnk' },
      { name: 'AutoCAD MEP 2027 - Deutsch (German) als AutoCAD', path: `${MEP}\\AutoCAD MEP 2027 - Deutsch (German) als AutoCAD.lnk` },
      { name: 'AutoCAD MEP 2027 - Deutsch (German)', path: `${MEP}\\AutoCAD MEP 2027 - Deutsch (German).lnk` },
      { name: 'Einstellungen von AutoCAD MEP 2027 - Deutsch (German) auf Vorgabe zurücksetzen', path: `${MEP}\\Einstellungen von AutoCAD MEP 2027.lnk` },
    ];
    const notFound = (shortcuts = SHORTCUTS) =>
      `notfound ${JSON.stringify({ reason: 'Das System kann die angegebene Datei nicht finden', shortcuts })}`;

    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
      vi.mocked(winHelper.request).mockResolvedValue(JSON.stringify(USER_ENV));
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    // An MCP client starts a server with a few variables only (12 in the MCP SDK on Windows), and
    // a program inherits them from CoDriver: AutoCAD MEP started so crashed its licensing agent
    // (measured), started with the user's environment it ran
    describe('environment', () => {
      it('should launch with the environment a Start menu launch gets, not the server\'s own', async () => {
        mockExecSuccess('ok');

        await launcher.launch('notepad');

        expect(winHelper.request).toHaveBeenCalledWith('environment', [], expect.any(Number));
        expect(mockExecFile.mock.calls[0]![2]).toEqual(expect.objectContaining({ env: USER_ENV, windowsHide: true }));
      });

      it('should launch with its own environment when the helper cannot build the user\'s', async () => {
        mockExecSuccess('ok');
        vi.mocked(winHelper.request).mockRejectedValue(new Error('CoDriver could not start its Windows helper'));
        const log = vi.spyOn(console, 'error').mockImplementation(() => {});

        await launcher.launch('notepad');

        expect((mockExecFile.mock.calls[0]![2] as { env?: unknown }).env).toBe(process.env);
        expect(log).toHaveBeenCalledWith(expect.stringContaining('could not start its Windows helper'));
        log.mockRestore();
      });
    });

    // A name that is no program goes to the Start menu, where only an entry of exactly that name
    // is started: the first one containing it was taken before, and "Einstellungen" (Settings)
    // would have reset AutoCAD's settings
    describe('Start menu', () => {
      it('should start the entry named exactly so, ignoring case', async () => {
        mockExecSequence([notFound(), 'ok']);

        const result = await launcher.launch('autocad mep 2027 - deutsch (german)');

        expect(result).toBe(`Launched: autocad mep 2027 - deutsch (german) (Start menu: ${MEP}\\AutoCAD MEP 2027 - Deutsch (German).lnk)`);
        expect(scriptOf(1)).toContain(`Start-Process -FilePath '${MEP}\\AutoCAD MEP 2027 - Deutsch (German).lnk'`);
        expect(mockExecFile.mock.calls[1]![2]).toEqual(expect.objectContaining({ env: USER_ENV }));
      });

      it('should start nothing for a part of a name, and name the entries containing it', async () => {
        mockExecSequence([notFound()]);

        await expect(launcher.launch('Einstellungen')).rejects.toThrow(
          'Failed to launch "Einstellungen": it is neither a program nor the name of a Start menu entry. ' +
            'Entries containing it: "Einstellungen von AutoCAD MEP 2027 - Deutsch (German) auf Vorgabe zurücksetzen", ' +
            '"AutoCAD-Einstellungen auf Vorgabe zurücksetzen". Pass one of these names exactly, or the full path of a program or shortcut.',
        );
        expect(mockExecFile).toHaveBeenCalledTimes(1);
      });

      it('should report why Start-Process failed when no entry contains the name', async () => {
        mockExecSequence([notFound([])]);

        await expect(launcher.launch('Nonexistent')).rejects.toThrow(
          'Failed to launch "Nonexistent": it is neither a program nor the name of a Start menu entry ' +
            '(Start-Process: Das System kann die angegebene Datei nicht finden).',
        );
      });

      // Win-Dev's Start menu has "Einstellungen" of a label program whose target on a network
      // drive is gone: Start-Process hung past the timeout there, and returned with no error after
      // 3.4 s for a gone local target (measured), so the launch would have been reported as done
      it('should refuse an entry whose program is gone', async () => {
        const label = { name: 'Einstellungen', path: 'C:\\SM\\Label für Windows\\Einstellungen.LNK' };
        mockExecSequence([notFound([label]), 'missing L:\\labelwin\\einstell.exe']);

        await expect(launcher.launch('Einstellungen')).rejects.toThrow(
          'Failed to launch "Einstellungen": the Start menu entry "C:\\SM\\Label für Windows\\Einstellungen.LNK" ' +
            'points to "L:\\labelwin\\einstell.exe", which does not exist.',
        );
        expect(scriptOf(1)).toContain('Test-Path -LiteralPath $target');
      });

      // Start-Process fails on a shortcut whose program asks for elevation and the user says no
      it('should report why Start-Process failed on the entry, without the script', async () => {
        const label = { name: 'Startcenter', path: 'C:\\SM\\Startcenter.lnk' };
        mockExecSequence([notFound([label]), 'failed Der Vorgang wurde durch den Benutzer abgebrochen.']);

        await expect(launcher.launch('Startcenter')).rejects.toThrow(
          'Failed to launch "Startcenter": Start-Process could not start "C:\\SM\\Startcenter.lnk" (Der Vorgang wurde durch den Benutzer abgebrochen).',
        );
      });

      it('should not report a launch on an unexpected answer', async () => {
        mockExecSequence([notFound([{ name: 'Startcenter', path: 'C:\\SM\\Startcenter.lnk' }]), 'WARNUNG: irgendwas']);

        await expect(launcher.launch('Startcenter')).rejects.toThrow('unexpected answer from PowerShell: WARNUNG: irgendwas');
      });

      // An empty name is contained in every entry: all of them would come back
      it('should refuse an empty name without running anything', async () => {
        await expect(launcher.launch('  ')).rejects.toThrow('Failed to launch "  ": no application name given.');
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should say so when PowerShell does not finish in time', async () => {
        mockExecFile.mockImplementation((...args: unknown[]) => {
          const cb = args.find((a, i) => typeof a === 'function' && i >= 2) as (err: Error | null) => void;
          cb(Object.assign(new Error('Command failed: powershell -NoProfile ... (the whole script)'), { killed: true }));
          return undefined as never;
        });

        await expect(launcher.launch('notepad')).rejects.toThrow(
          'Failed to launch "notepad": PowerShell did not finish within 15 s.',
        );
      });

      it('should escape single quotes in the shortcut path', async () => {
        mockExecSequence([notFound([{ name: "Bob's Tool", path: "C:\\SM\\Bob's Tool.lnk" }]), 'ok']);

        await launcher.launch("Bob's Tool");

        expect(scriptOf(1)).toContain("Start-Process -FilePath 'C:\\SM\\Bob''s Tool.lnk'");
      });

      it('should search the Start menus of all users and of the user by their known folders', async () => {
        mockExecSuccess('ok');

        await launcher.launch('notepad');

        // Not $env:ProgramData: an MCP client's environment may not have it
        expect(scriptOf(0)).toContain("GetFolderPath('CommonStartMenu')");
        expect(scriptOf(0)).toContain("GetFolderPath('StartMenu')");
      });

      // All 890 entries of Win-Dev would come back otherwise, and execFile buffers 1 MB of output
      it('should send back only the entries containing the name, ignoring case', async () => {
        mockExecSuccess('ok');

        await launcher.launch("  Bob's Tool ");

        expect(scriptOf(0)).toContain("$needle = 'Bob''s Tool'");
        expect(scriptOf(0)).toContain('$_.BaseName.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0');
      });
    });

    describe('pickShortcut', () => {
      it('should pick the entry with exactly the name', () => {
        expect(pickShortcut('AutoCAD MEP 2027 - Deutsch (German)', SHORTCUTS)).toEqual({ path: SHORTCUTS[2]!.path });
      });

      it('should list entries starting with the name first, shorter ones before longer ones', () => {
        expect(pickShortcut('AutoCAD MEP', SHORTCUTS)).toEqual({
          candidates: [
            'AutoCAD MEP 2027 - Deutsch (German)',
            'AutoCAD MEP 2027 - Deutsch (German) als AutoCAD',
            'Einstellungen von AutoCAD MEP 2027 - Deutsch (German) auf Vorgabe zurücksetzen',
          ],
        });
      });

      it('should list each name once and at most ten', () => {
        const many = Array.from({ length: 14 }, (_, i) => ({ name: `Tool ${i}`, path: `C:\\SM\\Tool ${i}.lnk` }));
        const twice = [...many, { name: 'Tool 0', path: 'C:\\User\\Tool 0.lnk' }];

        expect((pickShortcut('Tool', twice) as { candidates: string[] }).candidates).toHaveLength(10);
        expect(new Set((pickShortcut('Tool', twice) as { candidates: string[] }).candidates).size).toBe(10);
      });

      it('should take the first of several entries with exactly the name, the one for all users', () => {
        const both = [{ name: 'Editor', path: 'C:\\All\\Editor.lnk' }, { name: 'Editor', path: 'C:\\User\\Editor.lnk' }];

        expect(pickShortcut('Editor', both)).toEqual({ path: 'C:\\All\\Editor.lnk' });
      });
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

    // The processes behind the windows in WMCTRL_LIST
    const PROCS: Record<number, Proc> = {
      11665: { comm: 'firefox-bin', argv: ['/usr/lib/firefox/firefox-bin'], exe: '/usr/lib/firefox/firefox-bin' },
      13822: { comm: 'xfce4-terminal', argv: ['xfce4-terminal'], exe: '/usr/bin/xfce4-terminal' },
      20001: { comm: 'gnome-calculato', argv: ['/usr/bin/gnome-calculator'], exe: '/usr/bin/gnome-calculator' },
    };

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
      // Entries in subdirectories, as Wine creates them
      mkdirSync(join(user, 'wine', 'Programs'), { recursive: true });
      writeFileSync(join(user, 'wine', 'Programs', 'notepad.desktop'), '[Desktop Entry]\nName=Notepad Plus\nExec=wine notepad.exe\n');
      // Linux Mint ships KDE variants of its tools next to the regular entries
      mkdirSync(join(system, 'kde4'));
      writeFileSync(join(system, 'backup.desktop'), '[Desktop Entry]\nName=Backup Tool\nExec=mintbackup\nNotShowIn=KDE;\n');
      writeFileSync(join(system, 'kde4', 'backup.desktop'), '[Desktop Entry]\nName=Backup Tool\nExec=mintbackup\nOnlyShowIn=KDE;\n');
    });

    afterAll(() => {
      rmSync(dataDir, { recursive: true, force: true });
    });

    beforeEach(() => {
      stubLinux('x11', { kill });
      process.env.XDG_DATA_HOME = join(dataDir, 'home');
      process.env.XDG_DATA_DIRS = [join(dataDir, 'system'), join(dataDir, 'missing')].join(delimiter);
      process.env.XDG_CURRENT_DESKTOP = 'XFCE';
      mockSpawnOutcome();
      mockProc(PROCS);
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

      it('should find entries in subdirectories and launch them by their joined ID', async () => {
        await launcher.launch('Notepad Plus');

        // wine/Programs/notepad.desktop: the ID gtk-launch expects joins the path with "-"
        expect(mockSpawn.mock.calls[0]![0]).toBe('gtk-launch');
        expect(mockSpawn.mock.calls[0]![1]).toEqual(['wine-Programs-notepad']);
      });

      it('should prefer the regular entry over a variant for another desktop', async () => {
        await launcher.launch('Backup Tool');
        expect(mockSpawn.mock.calls[0]![1]).toEqual(['backup']);

        mockSpawn.mockClear();
        process.env.XDG_CURRENT_DESKTOP = 'KDE';
        await launcher.launch('Backup Tool');
        expect(mockSpawn.mock.calls[0]![1]).toEqual(['kde4-backup']);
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

      it('should report a failed lookup instead of claiming the app is not running', async () => {
        mockProcesses([], { pgrep: exitError(3) });

        await expect(launcher.isRunning('firefox')).rejects.toThrow(
          'Failed to check whether "firefox" is running'
        );
      });

      it('should say how to install a missing tool', async () => {
        mockProcesses([], { pgrep: exitError('ENOENT') });
        await expect(launcher.isRunning('firefox')).rejects.toThrow('pgrep is not installed');

        mockProcesses([11665], { wmctrl: exitError('ENOENT') });
        await expect(launcher.isRunning('firefox')).rejects.toThrow('sudo apt install wmctrl');
      });

      it('should not take a program sharing the first 15 characters for the app', async () => {
        // Both run under the kernel name "xdg-desktop-por"
        mockProcesses([700]);
        mockProc({
          700: { comm: 'xdg-desktop-por', argv: ['/usr/libexec/xdg-desktop-portal-gtk'], exe: '/usr/libexec/xdg-desktop-portal-gtk' },
        });

        await expect(launcher.isRunning('xdg-desktop-portal')).resolves.toBe(false);
      });

      it('should trust the kernel name for short names without inspecting /proc', async () => {
        mockProcesses([13822]);

        await expect(launcher.isRunning('xfce4-terminal')).resolves.toBe(true);
        expect(mockReadFile.mock.calls.filter(([path]) => String(path).startsWith('/proc/'))).toEqual([]);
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

      it('should only signal the processes whose full name matches', async () => {
        mockProcesses([700, 701, 702]);
        mockProc({
          700: { comm: 'xdg-desktop-por', argv: ['/usr/libexec/xdg-desktop-portal'], exe: '/usr/libexec/xdg-desktop-portal' },
          701: { comm: 'xdg-desktop-por', argv: ['/usr/libexec/xdg-desktop-portal-gtk'], exe: '/usr/libexec/xdg-desktop-portal-gtk' },
          702: { comm: 'xdg-desktop-por', argv: ['/usr/libexec/xdg-desktop-portal-xapp'] },
        });

        await launcher.quit('xdg-desktop-portal');

        expect(kill.mock.calls).toEqual([[700, 'SIGTERM']]);
      });

      it('should recognise a script by the path its interpreter runs', async () => {
        mockProcesses([710]);
        mockProc({
          710: {
            comm: 'some-long-pytho',
            argv: ['/usr/bin/python3', '/usr/bin/some-long-python-tool', '--tray'],
            exe: '/usr/bin/python3.12',
          },
        });

        await launcher.quit('Some-Long-Python-Tool');

        expect(kill.mock.calls).toEqual([[710, 'SIGTERM']]);
      });

      it('should tell a 15 character name from a longer one starting with it', async () => {
        mockProcesses([720, 721]);
        mockProc({
          720: { comm: 'accounts-daemon', argv: ['/usr/libexec/accounts-daemon'] },
          721: { comm: 'accounts-daemon', argv: ['/usr/libexec/accounts-daemon-helper'] },
        });

        await launcher.quit('accounts-daemon');

        expect(kill.mock.calls).toEqual([[720, 'SIGTERM']]);
      });

      it('should not signal a process it cannot confirm', async () => {
        // Exited in the meantime: nothing in /proc
        mockProcesses([730]);
        mockProc({});

        await expect(launcher.quit('xdg-desktop-portal')).rejects.toThrow('no running process found');
        expect(kill).not.toHaveBeenCalled();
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

      it('should mark entries meant for another desktop as hidden from the menu', () => {
        const kdeOnly = '[Desktop Entry]\nName=X\nExec=x\nOnlyShowIn=KDE;LXQt;\n';
        const notKde = '[Desktop Entry]\nName=X\nExec=x\nNotShowIn=KDE;\n';

        expect(parseDesktopEntry('x', kdeOnly, ['XFCE'])!.noDisplay).toBe(true);
        expect(parseDesktopEntry('x', kdeOnly, ['KDE'])!.noDisplay).toBe(false);
        expect(parseDesktopEntry('x', notKde, ['XFCE'])!.noDisplay).toBe(false);
        expect(parseDesktopEntry('x', notKde, ['ubuntu', 'KDE'])!.noDisplay).toBe(true);
        // Without a known desktop an OnlyShowIn entry is not for us either
        expect(parseDesktopEntry('x', kdeOnly, [])!.noDisplay).toBe(true);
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
