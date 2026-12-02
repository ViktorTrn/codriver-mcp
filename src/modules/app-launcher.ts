/**
 * AppLauncher Module
 * macOS: AppleScript/osascript
 * Windows: PowerShell (Start-Process, Stop-Process, Get-Process), launching with the user's
 *          environment from the C# helper (win-helper.ts)
 * Linux (X11): gtk-launch (desktop entries), pgrep (process lookup), wmctrl (closing windows)
 */

import { execFile, spawn } from 'node:child_process';
import { readdir, readFile, readlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { PS_FLAGS, PS_UTF8_OUTPUT, escapePowerShell } from './powershell.js';
import { assertX11, exitCode, listX11Windows, missingToolError, runTool, windowIdArg } from './linux.js';
import type { X11Window } from './linux.js';
import { winHelper } from './win-helper.js';

const execFileAsync = promisify(execFile);

/** Building the user's environment takes milliseconds in the Windows helper */
const ENVIRONMENT_TIMEOUT_MS = 5_000;

/** A PowerShell call of a Windows launch, including the Start menu search (0.7 s for 890 entries) */
const LAUNCH_TIMEOUT_MS = 15_000;

/** How many Start menu entries a refused name lists */
const MAX_CANDIDATES = 10;

/** A Windows Start menu shortcut: its name as the Start menu shows it, and its path */
export interface Shortcut {
  name: string;
  path: string;
}

/**
 * The Start menu entry a name starts, or the entries a refusal lists. Only an entry with exactly
 * the name (ignoring case) is started: the first entry containing the name used to be taken, and
 * "Einstellungen" (Windows Settings in German) would have run "AutoCAD-Einstellungen auf Vorgabe
 * zurücksetzen". Entries for all users come first, so of two with the same name theirs wins.
 */
export function pickShortcut(appName: string, shortcuts: Shortcut[]): { path: string } | { candidates: string[] } {
  const needle = appName.trim().toLowerCase();
  const exact = shortcuts.find((s) => s.name.toLowerCase() === needle);
  if (exact) return { path: exact.path };

  const names = [...new Set(shortcuts.map((s) => s.name).filter((n) => n.toLowerCase().includes(needle)))];
  const rank = (name: string): number => (name.toLowerCase().startsWith(needle) ? 0 : 1);
  names.sort((a, b) => rank(a) - rank(b) || a.length - b.length || a.localeCompare(b));
  return { candidates: names.slice(0, MAX_CANDIDATES) };
}

/** How long gtk-launch may take to hand over to the application */
const LAUNCHER_TIMEOUT_MS = 15000;

/** Longest process name the kernel keeps (TASK_COMM_LEN - 1); longer names are cut off */
const COMM_MAX = 15;

/** How deep desktop entries are searched below an applications directory */
const MAX_DESKTOP_DIR_DEPTH = 4;

/** The parts of a freedesktop.org desktop entry needed to find and launch an application */
export interface DesktopEntry {
  /** Desktop file ID, the argument gtk-launch expects (file name without .desktop) */
  id: string;
  /** Name and its translations (Name[de], ...) */
  names: string[];
  /** Name of the executable started by the entry */
  binary: string;
  /** WM_CLASS of the application's windows, if the entry declares it (StartupWMClass) */
  wmClass: string;
  /** Not shown in the application menu: NoDisplay, or meant for another desktop (OnlyShowIn/NotShowIn) */
  noDisplay: boolean;
}

/** Desktop environments of the session, e.g. ["X-Cinnamon"] or ["ubuntu", "GNOME"] */
function currentDesktops(): string[] {
  return (process.env.XDG_CURRENT_DESKTOP ?? '').split(':').filter(Boolean);
}

/**
 * Parse the [Desktop Entry] group of a .desktop file.
 * Returns null for entries that cannot be launched (hidden, not an application, no Exec).
 */
export function parseDesktopEntry(
  id: string,
  content: string,
  desktops: string[] = currentDesktops(),
): DesktopEntry | null {
  const names: string[] = [];
  let exec = '';
  let wmClass = '';
  let type = 'Application';
  let hidden = false;
  let noDisplay = false;
  let onlyShowIn: string[] | null = null;
  let notShowIn: string[] = [];
  let inEntry = false;

  for (const rawLine of content.split('\n')) {
    const line = rawLine.trim();
    if (line.startsWith('[')) {
      inEntry = line === '[Desktop Entry]';
      continue;
    }
    const eq = line.indexOf('=');
    if (!inEntry || eq < 0 || line.startsWith('#')) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    if (key === 'Name' || key.startsWith('Name[')) names.push(value);
    else if (key === 'Exec') exec = value;
    else if (key === 'StartupWMClass') wmClass = value;
    else if (key === 'Type') type = value;
    else if (key === 'Hidden') hidden = value === 'true';
    else if (key === 'NoDisplay') noDisplay = value === 'true';
    else if (key === 'OnlyShowIn') onlyShowIn = value.split(';').filter(Boolean);
    else if (key === 'NotShowIn') notShowIn = value.split(';').filter(Boolean);
  }

  if (hidden || type !== 'Application' || !exec) return null;
  // Variants for another desktop (e.g. kde4/*.desktop with OnlyShowIn=KDE) rank below the regular entry
  const otherDesktop =
    (onlyShowIn !== null && !onlyShowIn.some((d) => desktops.includes(d))) ||
    notShowIn.some((d) => desktops.includes(d));
  return { id, names, binary: execBinary(exec), wmClass, noDisplay: noDisplay || otherDesktop };
}

/** Executable name of an Exec line, skipping an `env VAR=value` prefix and unwrapping flatpak */
function execBinary(exec: string): string {
  const tokens = exec.split(/\s+/).map((t) => t.replace(/^["']|["']$/g, ''));
  const first = tokens.find((t) => t !== 'env' && !/^\w+=/.test(t)) ?? '';
  const name = basename(first);
  if (name === 'flatpak') {
    const command = tokens.find((t) => t.startsWith('--command='));
    if (command) return basename(command.slice('--command='.length));
  }
  return name;
}

/**
 * How well a desktop entry matches a name given by the user (0 = not at all).
 * Exact matches on ID, name and executable rank above partial ones.
 */
export function scoreDesktopEntry(entry: DesktopEntry, appName: string): number {
  const needle = appName.trim().toLowerCase();
  if (!needle) return 0;
  const id = entry.id.toLowerCase();
  const names = entry.names.map((n) => n.toLowerCase());

  let score = 0;
  if (id === needle) score = 100;
  else if (names.includes(needle)) score = 90;
  else if (entry.binary.toLowerCase() === needle) score = 80;
  // Reverse-DNS IDs: "calculator" matches org.gnome.Calculator
  else if (id.split('.').pop() === needle) score = 70;
  else if (names.some((n) => n.startsWith(needle))) score = 50;
  else if (names.some((n) => n.includes(needle))) score = 40;

  // Prefer what the application menu shows over hidden helper entries
  return score > 0 && entry.noDisplay ? score - 5 : score;
}

/**
 * Whether a window's WM_CLASS ("instance.Class" as printed by wmctrl) has the given
 * instance or class name. Both parts may contain dots themselves.
 */
function hasWmClass(wmClass: string, name: string): boolean {
  const haystack = wmClass.toLowerCase();
  const needle = name.toLowerCase();
  return haystack.startsWith(`${needle}.`) || haystack.endsWith(`.${needle}`);
}

/** Escape a string for use as a literal in a POSIX extended regular expression */
function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}


export class AppLauncher {
  /**
   * Launch an application by name.
   */
  async launch(appName: string): Promise<string> {
    if (process.platform === 'darwin') return this.launchMacOS(appName);
    if (process.platform === 'win32') return this.launchWindows(appName);
    if (process.platform === 'linux') return this.launchLinux(appName);
    throw new Error(`App launching not implemented for ${process.platform}.`);
  }

  /**
   * Quit an application by name.
   */
  async quit(appName: string): Promise<string> {
    if (process.platform === 'darwin') return this.quitMacOS(appName);
    if (process.platform === 'win32') return this.quitWindows(appName);
    if (process.platform === 'linux') return this.quitLinux(appName);
    throw new Error(`App quitting not implemented for ${process.platform}.`);
  }

  /**
   * Check if an application is currently running.
   */
  async isRunning(appName: string): Promise<boolean> {
    if (process.platform === 'darwin') return this.isRunningMacOS(appName);
    if (process.platform === 'win32') return this.isRunningWindows(appName);
    if (process.platform === 'linux') return this.isRunningLinux(appName);
    return false;
  }

  // --- macOS Implementation ---

  private async launchMacOS(appName: string): Promise<string> {
    const script = `tell application "${this.escapeAppleScript(appName)}" to activate`;
    try {
      await execFileAsync('osascript', ['-e', script], { timeout: 10000 });
      return `Launched: ${appName}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to launch "${appName}": ${msg}`);
    }
  }

  private async quitMacOS(appName: string): Promise<string> {
    const script = `tell application "${this.escapeAppleScript(appName)}" to quit`;
    try {
      await execFileAsync('osascript', ['-e', script], { timeout: 10000 });
      return `Quit: ${appName}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to quit "${appName}": ${msg}`);
    }
  }

  private async isRunningMacOS(appName: string): Promise<boolean> {
    const script = `tell application "System Events" to (name of processes) contains "${this.escapeAppleScript(appName)}"`;
    try {
      const { stdout } = await execFileAsync('osascript', ['-e', script], { timeout: 5000 });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  private escapeAppleScript(str: string): string {
    return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
  }

  // --- Windows Implementation ---

  /**
   * Start-Process takes a program, a path, a document or a URL. Any other name goes to the Start
   * menus, where only an entry of exactly that name is started (pickShortcut). Both run with the
   * environment a Start menu launch gets, not with the server's own (userEnvironment).
   */
  private async launchWindows(appName: string): Promise<string> {
    // An empty name is contained in every Start menu entry
    if (!appName.trim()) throw new Error(`Failed to launch "${appName}": no application name given.`);
    // The Start menus by their known folders: $env:ProgramData may be missing from the
    // environment an MCP client starts the server with, and so from this PowerShell's. Only the
    // entries containing the name come back (IndexOf: -like would take [ ] * ? as wildcards)
    const script = `
try {
  Start-Process '${escapePowerShell(appName)}' -ErrorAction Stop
  Write-Output 'ok'
} catch {
  $reason = $_.Exception.Message
  $needle = '${escapePowerShell(appName.trim())}'
  $shortcuts = @(@([Environment]::GetFolderPath('CommonStartMenu'), [Environment]::GetFolderPath('StartMenu')) |
    Where-Object { $_ -and (Test-Path -LiteralPath $_) } |
    ForEach-Object { Get-ChildItem -LiteralPath $_ -Recurse -Filter '*.lnk' -ErrorAction SilentlyContinue } |
    Where-Object { $_.BaseName.IndexOf($needle, [StringComparison]::OrdinalIgnoreCase) -ge 0 } |
    ForEach-Object { @{ name = $_.BaseName; path = $_.FullName } })
  Write-Output ('notfound ' + (ConvertTo-Json -Compress -Depth 4 -InputObject @{ reason = $reason; shortcuts = $shortcuts }))
}`;

    try {
      const env = await this.userEnvironment();
      const answer = await this.runPowerShell(script, env);
      if (answer === 'ok') return `Launched: ${appName}`;
      if (!answer.startsWith('notfound ')) throw new Error(`unexpected answer from PowerShell: ${answer.slice(0, 200)}`);

      const { reason, shortcuts } = JSON.parse(answer.slice('notfound '.length)) as { reason: string; shortcuts: Shortcut[] };
      const pick = pickShortcut(appName, shortcuts);
      if ('path' in pick) {
        // A shortcut whose program is gone: Start-Process returned with no error after 3.4 s for
        // a gone local target and hung past the timeout for one on a network drive (measured).
        // Shortcuts without a file target (shell items, some installers' entries) start unchecked
        // TargetPath comes with variables expanded (%windir% of Character Map's, measured)
        const shortcut = escapePowerShell(pick.path);
        const started = await this.runPowerShell(
          `$target = (New-Object -ComObject WScript.Shell).CreateShortcut('${shortcut}').TargetPath
if ($target -and -not (Test-Path -LiteralPath $target)) {
  Write-Output ('missing ' + $target)
} else {
  try {
    Start-Process -FilePath '${shortcut}' -ErrorAction Stop
    Write-Output 'ok'
  } catch {
    Write-Output ('failed ' + $_.Exception.Message)
  }
}`,
          env,
        );
        if (started.startsWith('missing ')) {
          throw new Error(
            `the Start menu entry "${pick.path}" points to "${started.slice('missing '.length)}", which does not exist.`,
          );
        }
        if (started.startsWith('failed ')) {
          const reason = started.slice('failed '.length).trim().replace(/\.$/, '');
          throw new Error(`Start-Process could not start "${pick.path}" (${reason}).`);
        }
        if (started !== 'ok') throw new Error(`unexpected answer from PowerShell: ${started.slice(0, 200)}`);
        return `Launched: ${appName} (Start menu: ${pick.path})`;
      }
      throw new Error(
        pick.candidates.length > 0
          ? 'it is neither a program nor the name of a Start menu entry. Entries containing it: ' +
              `${pick.candidates.map((name) => `"${name}"`).join(', ')}. ` +
              'Pass one of these names exactly, or the full path of a program or shortcut.'
          : `it is neither a program nor the name of a Start menu entry (Start-Process: ${reason.trim().replace(/\.$/, '')}).`,
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to launch "${appName}": ${msg}`);
    }
  }

  /**
   * The environment a program started from the Start menu gets, built by the C# helper. An MCP
   * client starts the server with a few variables only (12 in the MCP SDK on Windows), and a
   * program inherits them: AutoCAD MEP started so crashed its licensing agent (measured on
   * Windows 11). Without the helper (Constrained Language Mode, for one) the server's own.
   */
  private async userEnvironment(): Promise<NodeJS.ProcessEnv> {
    try {
      return JSON.parse(await winHelper.request('environment', [], ENVIRONMENT_TIMEOUT_MS)) as NodeJS.ProcessEnv;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      console.error(`${msg} Launching with CoDriver's own environment.`);
      return process.env;
    }
  }

  /** Run a PowerShell script hidden and return its output, trimmed */
  private async runPowerShell(script: string, env: NodeJS.ProcessEnv): Promise<string> {
    try {
      const { stdout } = await execFileAsync('powershell', [...PS_FLAGS, PS_UTF8_OUTPUT + script], {
        windowsHide: true,
        timeout: LAUNCH_TIMEOUT_MS,
        env,
      });
      return String(stdout).trim();
    } catch (error) {
      // Its own message would be "Command failed:" followed by the whole script
      if ((error as { killed?: boolean }).killed) {
        throw new Error(`PowerShell did not finish within ${LAUNCH_TIMEOUT_MS / 1000} s.`);
      }
      throw error;
    }
  }

  private async quitWindows(appName: string): Promise<string> {
    const safe = escapePowerShell(appName);
    const script = `Stop-Process -Name '${safe}' -ErrorAction Stop`;

    try {
      await execFileAsync('powershell', [...PS_FLAGS, PS_UTF8_OUTPUT + script], { windowsHide: true, timeout: 10000 });
      return `Quit: ${appName}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to quit "${appName}": ${msg}`);
    }
  }

  private async isRunningWindows(appName: string): Promise<boolean> {
    const safe = escapePowerShell(appName);
    const script = `if (Get-Process -Name '${safe}' -ErrorAction SilentlyContinue) { Write-Output 'true' } else { Write-Output 'false' }`;

    try {
      const { stdout } = await execFileAsync('powershell', [...PS_FLAGS, PS_UTF8_OUTPUT + script], { windowsHide: true, timeout: 5000 });
      return stdout.trim() === 'true';
    } catch {
      return false;
    }
  }

  // --- Linux (X11) Implementation ---

  private async launchLinux(appName: string): Promise<string> {
    assertX11();
    try {
      const entry = await this.findDesktopEntry(appName);
      // Without a desktop entry appName may still be an executable on the PATH (e.g. "xeyes")
      const [cmd, args] = entry ? ['gtk-launch', [entry.id]] : [appName, []];
      try {
        await this.startDetached(cmd, args, entry != null);
      } catch (error) {
        if (exitCode(error) !== 'ENOENT') throw error;
        throw entry
          ? missingToolError('gtk-launch')
          : new Error(
              'no application with that name found. Use the name from the application menu, ' +
              'a desktop file ID (e.g. "org.gnome.Calculator") or an executable name.'
            );
      }
      return `Launched: ${appName}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to launch "${appName}": ${msg}`);
    }
  }

  /**
   * Close the application's windows the way the close button does, so it can save or ask.
   * Processes without a window (tray apps, daemons) get SIGTERM instead.
   */
  private async quitLinux(appName: string): Promise<string> {
    assertX11();
    try {
      const { pids, windows } = await this.findAppLinux(appName);
      if (pids.length === 0 && windows.length === 0) throw new Error('no running process found');

      if (windows.length > 0) {
        for (const win of windows) {
          await runTool('wmctrl', ['-i', '-c', windowIdArg(win.id)]);
        }
      } else {
        // "node" would otherwise match this server as well
        for (const pid of pids) {
          if (pid !== process.pid) process.kill(pid, 'SIGTERM');
        }
      }
      return `Quit: ${appName}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to quit "${appName}": ${msg}`);
    }
  }

  private async isRunningLinux(appName: string): Promise<boolean> {
    assertX11();
    try {
      const { pids, windows } = await this.findAppLinux(appName);
      return pids.length > 0 || windows.length > 0;
    } catch (error) {
      // "Nothing matches" is not an error (see pgrepLinux). What arrives here, such as a
      // missing tool, leaves the state unknown, and "not running" would be a wrong answer
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to check whether "${appName}" is running: ${msg}`);
    }
  }

  /**
   * Processes and windows of an application. Tries the given name, and the executable, ID and
   * StartupWMClass of the matching desktop entry, so "Calculator" and "gnome-calculator" both work.
   * Processes are matched by name (pgrep); windows also by WM_CLASS, which finds applications
   * whose process is named differently from their launcher (firefox runs as firefox-bin).
   */
  private async findAppLinux(appName: string): Promise<{ pids: number[]; windows: X11Window[] }> {
    const entry = await this.findDesktopEntry(appName);
    const names = [...new Set(
      [appName.trim(), entry?.binary, entry?.id, entry?.wmClass].filter((n): n is string => !!n)
    )];

    const [pids, allWindows] = await Promise.all([this.pgrepLinux(names), listX11Windows()]);
    const windows = allWindows.filter(
      (w) => pids.includes(w.pid) || names.some((n) => hasWmClass(w.wmClass, n))
    );
    return { pids, windows };
  }

  /** PIDs of the processes with one of the given names (case-insensitive) */
  private async pgrepLinux(names: string[]): Promise<number[]> {
    // pgrep matches the kernel's process name, which is cut off after 15 characters
    const pattern = names.map((n) => escapeRegex(n.slice(0, COMM_MAX))).join('|');
    let pids: number[];
    try {
      const { stdout } = await runTool('pgrep', ['-x', '-i', '--', `(${pattern})`]);
      pids = stdout.split('\n').map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
    } catch (error) {
      // pgrep exits 1 when nothing matches
      if (exitCode(error) === 1) return [];
      throw error;
    }

    // A name that fills the 15 characters also matches every other program starting with it
    // (xdg-desktop-portal and xdg-desktop-portal-gtk both run as "xdg-desktop-por"), so those
    // matches are confirmed against the full name before anything is closed or signalled
    const wanted = names.map((n) => n.toLowerCase());
    if (wanted.every((n) => n.length < COMM_MAX)) return pids;
    const confirmed = await Promise.all(
      pids.map(async (pid) => ((await this.hasProcessNameLinux(pid, wanted)) ? pid : null))
    );
    return confirmed.filter((pid): pid is number => pid !== null);
  }

  /** Whether a process really carries one of the (lower-case) names, not just its first 15 characters */
  private async hasProcessNameLinux(pid: number, wanted: string[]): Promise<boolean> {
    const read = async (file: string): Promise<string> => {
      try {
        return await readFile(`/proc/${pid}/${file}`, 'utf8');
      } catch {
        return ''; // Process gone, or not ours to inspect
      }
    };

    // The kernel name is exact for names shorter than its limit
    const comm = (await read('comm')).trim().toLowerCase();
    if (comm.length < COMM_MAX && wanted.includes(comm)) return true;

    // Full names: the executable, argv[0], and argv[1] for scripts run by an interpreter
    const candidates = (await read('cmdline')).split('\0').slice(0, 2);
    try {
      candidates.push((await readlink(`/proc/${pid}/exe`)).replace(/ \(deleted\)$/, ''));
    } catch {
      // Not readable for processes of other users
    }
    return candidates.some((c) => c !== '' && wanted.includes(basename(c).toLowerCase()));
  }

  /** Directories holding .desktop files, in order of precedence (XDG Base Directory spec) */
  private applicationDirs(): string[] {
    const env = process.env;
    const dataHome = env.XDG_DATA_HOME || join(homedir(), '.local', 'share');
    // A PATH-like list: ":" on Linux. path.delimiter keeps the tests working on a Windows host,
    // where the temporary directories they use contain a drive letter colon
    const dataDirs = (env.XDG_DATA_DIRS || '/usr/local/share:/usr/share').split(delimiter).filter(Boolean);
    return [dataHome, ...dataDirs].map((dir) => join(dir, 'applications'));
  }

  /** Find the desktop entry that best matches a name, or null if none does */
  private async findDesktopEntry(appName: string): Promise<DesktopEntry | null> {
    const seen = new Set<string>();
    let best: DesktopEntry | null = null;
    let bestScore = 0;

    for (const dir of this.applicationDirs()) {
      for (const { id, path } of await this.listDesktopFiles(dir)) {
        // An entry in an earlier directory overrides one with the same ID later on
        if (seen.has(id)) continue;
        seen.add(id);
        let entry: DesktopEntry | null;
        try {
          entry = parseDesktopEntry(id, await readFile(path, 'utf8'));
        } catch {
          continue; // Unreadable file or dangling symlink
        }
        const score = entry ? scoreDesktopEntry(entry, appName) : 0;
        if (score > bestScore) {
          best = entry;
          bestScore = score;
        }
      }
    }
    return best;
  }

  /**
   * The .desktop files of an applications directory with their desktop file IDs, direct
   * children first. An entry in a subdirectory gets its path joined with "-" as its ID:
   * kde4/mintreport.desktop is "kde4-mintreport", which is also what gtk-launch expects.
   */
  private async listDesktopFiles(
    dir: string,
    prefix = '',
    depth = 0,
  ): Promise<Array<{ id: string; path: string }>> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return []; // Directory does not exist
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

    const files: Array<{ id: string; path: string }> = [];
    for (const entry of entries) {
      if (!entry.isDirectory() && entry.name.endsWith('.desktop')) {
        files.push({ id: prefix + entry.name.slice(0, -'.desktop'.length), path: join(dir, entry.name) });
      }
    }
    if (depth < MAX_DESKTOP_DIR_DEPTH) {
      for (const entry of entries) {
        if (entry.isDirectory()) {
          files.push(...await this.listDesktopFiles(join(dir, entry.name), `${prefix}${entry.name}-`, depth + 1));
        }
      }
    }
    return files;
  }

  /**
   * Start a process that outlives the server, in its own session and without inherited pipes.
   * execFile cannot be used here: the application inherits stdout/stderr from gtk-launch, so
   * the pipes would stay open and the call would only return when the application exits.
   * With waitForExit (a launcher such as gtk-launch, which hands over and exits) the promise
   * settles on the exit code; otherwise once the process has been spawned.
   */
  private startDetached(cmd: string, args: string[], waitForExit: boolean): Promise<void> {
    return new Promise((resolve, reject) => {
      const child = spawn(cmd, args, {
        detached: true,
        stdio: 'ignore',
        // A launcher that does not hand over is stopped; the application itself is never killed
        ...(waitForExit ? { timeout: LAUNCHER_TIMEOUT_MS } : {}),
      });
      child.once('error', reject);
      if (waitForExit) {
        child.once('exit', (code, signal) => {
          if (code === 0) resolve();
          else if (signal) reject(new Error(`${cmd} did not finish within ${LAUNCHER_TIMEOUT_MS / 1000}s`));
          else reject(new Error(`${cmd} exited with code ${code}`));
        });
      } else {
        child.once('spawn', () => {
          // The application keeps running on its own; do not keep the server alive for it
          child.unref();
          resolve();
        });
      }
    });
  }
}

export const appLauncher = new AppLauncher();
