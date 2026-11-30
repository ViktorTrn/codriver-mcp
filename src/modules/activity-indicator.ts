/**
 * ActivityIndicator Module
 * Shows the user that CoDriver is working on the desktop, so they do not get in its way:
 * a bluish glow along the screen edges, from the first tool call until a while after the last.
 *
 * A helper process draws the border; this module tells it over stdin when to show and hide:
 *   macOS:       AppKit, scripts/activity_overlay.swift (run by the Swift interpreter)
 *   Linux (X11): GTK 3, scripts/activity_overlay.py
 *   Windows:     Win32 layered windows, scripts/activity_overlay.ps1 (C# compiled by Add-Type)
 *
 * The indicator is a courtesy, never a requirement: whatever goes wrong here, tools keep working.
 */

import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { assertX11 } from './linux.js';
import { hasSwiftToolchain } from './macos.js';
import { PS_FLAGS } from './powershell.js';

const scriptPath = (name: string): string =>
  fileURLToPath(new URL(`../../scripts/${name}`, import.meta.url));

/** Signals a crashing helper dies from; any other signal ended it on purpose (dispose, logout) */
const CRASH_SIGNALS = new Set<string>(['SIGABRT', 'SIGBUS', 'SIGFPE', 'SIGILL', 'SIGSEGV', 'SIGTRAP']);

/** How to start the overlay helper on this platform */
interface HelperLaunch {
  command: string;
  args: string[];
  env?: NodeJS.ProcessEnv;
  /** What the helper needs, for the message when it cannot run */
  requirement: string;
  /** Checked once before the first start; false means the helper cannot run here */
  available?: () => boolean;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The overlay helper for the current platform, or null where there is none */
function helperLaunch(): HelperLaunch | null {
  switch (process.platform) {
    case 'darwin':
      return {
        command: 'swift',
        args: [scriptPath('activity_overlay.swift')],
        requirement: 'It needs the Swift toolchain (xcode-select --install).',
        // Without the Command Line Tools, swift would open an install dialog that takes the focus
        available: hasSwiftToolchain,
      };
    case 'linux':
      try {
        assertX11();
      } catch {
        return null;
      }
      return {
        command: 'python3',
        args: [scriptPath('activity_overlay.py')],
        // Keep the helper out of the accessibility tree that desktop_read_ui reads
        env: { ...process.env, NO_AT_BRIDGE: '1' },
        requirement: 'It needs python3 with GTK 3 (sudo apt install python3-gi gir1.2-gtk-3.0).',
      };
    case 'win32':
      return {
        command: 'powershell',
        // The script goes in as a command, not as a file: an execution policy set by group
        // policy blocks script files, whatever -ExecutionPolicy says
        args: [...PS_FLAGS, readFileSync(scriptPath('activity_overlay.ps1'), 'utf8')],
        requirement: 'It needs Windows PowerShell 5.1 (powershell.exe), part of Windows 10 and 11.',
      };
    default:
      return null;
  }
}

/**
 * How long the border stays after the last tool call. Claude thinks for several seconds
 * between two calls; a border that vanishes in between would signal "done" too early.
 */
export const DEFAULT_IDLE_MS = 15000;

export class ActivityIndicator {
  private child: ChildProcess | null = null;
  private runningTools = 0;
  private visible = false;
  private hideTimer: NodeJS.Timeout | null = null;
  private unavailable = false;

  constructor(private readonly idleMs: number = DEFAULT_IDLE_MS) {}

  /** A tool call starts: show the border */
  begin(): void {
    this.runningTools++;
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.setVisible(true);
  }

  /** A tool call is over: hide the border once no other call follows within the idle time */
  end(): void {
    this.runningTools = Math.max(0, this.runningTools - 1);
    if (this.runningTools > 0) return;
    this.hideTimer = setTimeout(() => {
      this.hideTimer = null;
      this.setVisible(false);
    }, this.idleMs);
    // A pending hide must not keep the server process alive
    this.hideTimer.unref();
  }

  /** Remove the border and stop the helper */
  dispose(): void {
    if (this.hideTimer) {
      clearTimeout(this.hideTimer);
      this.hideTimer = null;
    }
    this.child?.kill();
    this.child = null;
    this.visible = false;
  }

  private setVisible(visible: boolean): void {
    if (visible === this.visible) return;
    const child = visible ? this.helper() : this.child;
    if (!child?.stdin?.writable) return;
    child.stdin.write(visible ? 'show\n' : 'hide\n');
    this.visible = visible;
  }

  /** The running helper, started on first use; null where there is none */
  private helper(): ChildProcess | null {
    if (this.child) return this.child;
    if (this.unavailable) return null;
    let launch: HelperLaunch | null;
    try {
      launch = helperLaunch();
    } catch (error) {
      // The helper script is missing or unreadable: the installation is broken
      this.giveUp(`its script could not be read (${errorText(error)})`, 'Reinstall codriver-mcp.');
      return null;
    }
    if (!launch) {
      this.unavailable = true;
      return null;
    }
    if (launch.available && !launch.available()) {
      this.giveUp('its toolchain is missing', launch.requirement);
      return null;
    }

    let child: ChildProcess;
    try {
      child = spawn(launch.command, launch.args, {
        stdio: ['pipe', 'ignore', 'ignore'],
        // No console window for a helper started from Claude Desktop; no effect elsewhere
        windowsHide: true,
        ...(launch.env ? { env: launch.env } : {}),
      });
    } catch (error) {
      // spawn reports most failures as an 'error' event, but throws for some (EPERM, ENOMEM)
      this.giveUp(`the helper could not start (${errorText(error)})`, launch.requirement);
      return null;
    }
    child.once('error', (error) =>
      this.helperGone(child, `the helper could not start (${error.message})`, launch.requirement));
    child.once('exit', (code, signal) => {
      // Ended by a signal other than a crash: dispose or session shutdown, not a failure
      const failure =
        code !== null
          ? code !== 0 ? `the helper exited with code ${code}` : null
          : signal && CRASH_SIGNALS.has(signal) ? `the helper crashed (${signal})` : null;
      this.helperGone(child, failure, launch.requirement);
    });
    // The helper may exit while a command is on its way
    child.stdin?.on('error', () => {});
    // The helper ends itself when our end of the pipe closes; it must not keep us alive
    child.unref();
    (child.stdin as { unref?: () => void } | null)?.unref?.();
    this.child = child;
    return child;
  }

  /** The helper is gone; failure says why, null when it was ended on purpose */
  private helperGone(child: ChildProcess, failure: string | null, requirement: string): void {
    if (this.child === child) {
      this.child = null;
      this.visible = false;
    }
    if (failure) this.giveUp(failure, requirement);
  }

  /** Stop trying for the rest of the session, and say why once */
  private giveUp(reason: string, requirement: string): void {
    if (this.unavailable) return;
    // Do not start it again on every tool call
    this.unavailable = true;
    console.error(`CoDriver: the activity border is not available: ${reason}. ${requirement} Tools work without it.`);
  }
}

/**
 * Indicator as configured by the environment:
 * CODRIVER_INDICATOR=off disables it, CODRIVER_INDICATOR_IDLE_MS sets how long it lingers.
 */
export function createActivityIndicator(env: NodeJS.ProcessEnv = process.env): ActivityIndicator | undefined {
  if (['0', 'off', 'false', 'no'].includes((env.CODRIVER_INDICATOR ?? '').trim().toLowerCase())) {
    return undefined;
  }
  const idleMs = Number(env.CODRIVER_INDICATOR_IDLE_MS);
  const valid = env.CODRIVER_INDICATOR_IDLE_MS?.trim() && Number.isFinite(idleMs) && idleMs >= 0;
  return new ActivityIndicator(valid ? idleMs : DEFAULT_IDLE_MS);
}
