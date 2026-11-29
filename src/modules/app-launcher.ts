/**
 * AppLauncher Module
 * macOS: AppleScript/osascript
 * Windows: PowerShell (Start-Process, Stop-Process, Get-Process)
 * Linux (X11): gtk-launch (desktop entries), pgrep (process lookup), wmctrl (closing windows)
 */

import { execFile, spawn } from 'node:child_process';
import { readdir, readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, delimiter, join } from 'node:path';
import { promisify } from 'node:util';
import { PS_FLAGS, PS_UTF8_OUTPUT, escapePowerShell } from './powershell.js';
import { assertX11, exitCode, listX11Windows, missingToolError, runTool, windowIdArg } from './linux.js';
import type { X11Window } from './linux.js';

const execFileAsync = promisify(execFile);

/** How long gtk-launch may take to hand over to the application */
const LAUNCHER_TIMEOUT_MS = 15000;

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
  noDisplay: boolean;
}

/**
 * Parse the [Desktop Entry] group of a .desktop file.
 * Returns null for entries that cannot be launched (hidden, not an application, no Exec).
 */
export function parseDesktopEntry(id: string, content: string): DesktopEntry | null {
  const names: string[] = [];
  let exec = '';
  let wmClass = '';
  let type = 'Application';
  let hidden = false;
  let noDisplay = false;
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
  }

  if (hidden || type !== 'Application' || !exec) return null;
  return { id, names, binary: execBinary(exec), wmClass, noDisplay };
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

  private async launchWindows(appName: string): Promise<string> {
    const safe = escapePowerShell(appName);
    // Try Start-Process first, then fallback to Start Menu shortcut search
    const script = `
try {
  Start-Process '${safe}'
  Write-Output 'ok'
} catch {
  $shortcut = Get-ChildItem "$env:ProgramData\\Microsoft\\Windows\\Start Menu" -Recurse -Filter '*.lnk' | Where-Object { $_.BaseName -like '*${safe}*' } | Select-Object -First 1
  if ($shortcut) {
    Start-Process $shortcut.FullName
    Write-Output 'ok'
  } else {
    throw "Application '${safe}' not found"
  }
}`;

    try {
      await execFileAsync('powershell', [...PS_FLAGS, PS_UTF8_OUTPUT + script], { windowsHide: true, timeout: 15000 });
      return `Launched: ${appName}`;
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to launch "${appName}": ${msg}`);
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
    // Outside the try: under Wayland "not running" would be a wrong answer, not a failed lookup
    assertX11();
    try {
      const { pids, windows } = await this.findAppLinux(appName);
      return pids.length > 0 || windows.length > 0;
    } catch {
      return false;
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
    const pattern = names.map((n) => escapeRegex(n.slice(0, 15))).join('|');
    try {
      const { stdout } = await runTool('pgrep', ['-x', '-i', '--', `(${pattern})`]);
      return stdout.split('\n').map(Number).filter((pid) => Number.isInteger(pid) && pid > 0);
    } catch (error) {
      // pgrep exits 1 when nothing matches
      if (exitCode(error) === 1) return [];
      throw error;
    }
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
      let files: string[];
      try {
        files = (await readdir(dir)).filter((f) => f.endsWith('.desktop')).sort();
      } catch {
        continue; // Directory does not exist
      }
      for (const file of files) {
        const id = file.slice(0, -'.desktop'.length);
        // An entry in an earlier directory overrides one with the same ID later on
        if (seen.has(id)) continue;
        seen.add(id);
        let entry: DesktopEntry | null;
        try {
          entry = parseDesktopEntry(id, await readFile(join(dir, file), 'utf8'));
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
