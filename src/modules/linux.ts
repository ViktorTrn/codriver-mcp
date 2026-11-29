/**
 * Linux (X11) helpers shared by the Linux implementations.
 * Wayland is rejected: it blocks global screenshots, window management and input injection.
 */

import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

/** apt package providing each external tool, for an actionable "not installed" error */
const TOOL_PACKAGES: Record<string, string> = {
  wmctrl: 'wmctrl',
  xdotool: 'xdotool',
  xprop: 'x11-utils',
  xwininfo: 'x11-utils',
  'gtk-launch': 'libgtk-3-bin',
  pgrep: 'procps',
  python3: 'python3 python3-pyatspi',
};

export type SessionType = 'x11' | 'wayland' | 'none';

/**
 * Detect the display server from the session environment.
 * XDG_SESSION_TYPE is authoritative; WAYLAND_DISPLAY covers sessions that do not set it.
 * A Wayland session also sets DISPLAY (XWayland), so DISPLAY alone only counts as X11 last.
 */
export function detectSessionType(env: NodeJS.ProcessEnv = process.env): SessionType {
  const sessionType = env.XDG_SESSION_TYPE?.toLowerCase();
  if (sessionType === 'wayland') return 'wayland';
  if (sessionType !== 'x11' && env.WAYLAND_DISPLAY) return 'wayland';
  return env.DISPLAY ? 'x11' : 'none';
}

/**
 * Throw unless running in an X11 session. Called at the start of every Linux code path.
 */
export function assertX11(env: NodeJS.ProcessEnv = process.env): void {
  const session = detectSessionType(env);
  if (session === 'wayland') {
    throw new Error(
      'CoDriver does not support Wayland sessions: Wayland blocks global screenshots, ' +
      'window management and input injection. Log out and choose an X11 session at the ' +
      'login screen (e.g. "Cinnamon" instead of "Cinnamon on Wayland").'
    );
  }
  if (session === 'none') {
    throw new Error(
      'No X11 display found (DISPLAY is not set). CoDriver must run inside an X11 desktop session.'
    );
  }
}

/** Error for an external tool that is not installed, naming the package that provides it */
export function missingToolError(cmd: string): Error {
  return new Error(
    `${cmd} is not installed. Install it with: sudo apt install ${TOOL_PACKAGES[cmd] ?? cmd}`
  );
}

/** Exit code (number) or spawn error code (e.g. 'ENOENT') of a failed execFile call */
export function exitCode(error: unknown): number | string | undefined {
  return (error as { code?: number | string } | null)?.code;
}

/**
 * Run an external tool without a shell.
 * A missing binary becomes an error naming the package to install.
 */
export async function runTool(
  cmd: string,
  args: string[],
  options: { timeout?: number; maxBuffer?: number } = {},
): Promise<{ stdout: string; stderr: string }> {
  try {
    const { stdout, stderr } = await execFileAsync(cmd, args, { timeout: 10000, ...options });
    return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') };
  } catch (error) {
    if (exitCode(error) === 'ENOENT') throw missingToolError(cmd);
    throw error;
  }
}

/**
 * Run an external tool and feed it text on stdin.
 * This keeps the text out of the process arguments, which any local user can read while the
 * tool runs, and free of their length limit.
 */
export function runToolWithInput(
  cmd: string,
  args: string[],
  input: string,
  timeout = 10000,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'], timeout });
    let stderr = '';
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once('error', (error) => {
      reject(exitCode(error) === 'ENOENT' ? missingToolError(cmd) : error);
    });
    child.once('close', (code, signal) => {
      if (code === 0) return resolve();
      const reason = signal ? `was terminated by ${signal}` : `exited with code ${code}`;
      reject(new Error(stderr.trim() || `${cmd} ${reason}`));
    });
    // A tool that exits early closes the pipe; its exit code already tells the story
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/** One line of `wmctrl -l -p -x` */
export interface X11Window {
  id: number;
  /** Workspace index, -1 for sticky windows (panel, desktop) */
  desktop: number;
  /** 0 if the application does not set _NET_WM_PID */
  pid: number;
  /** WM_CLASS as "instance.Class" */
  wmClass: string;
  title: string;
}

/**
 * Parse `wmctrl -l -p -x`. Columns: id, desktop, pid, WM_CLASS, client machine, title.
 * WM_CLASS may contain single spaces, so it ends at the first run of two or more.
 */
export function parseWmctrlList(stdout: string): X11Window[] {
  const windows: X11Window[] = [];
  for (const line of stdout.split('\n')) {
    const match = /^(0x[0-9a-f]+)\s+(-?\d+)\s+(\d+)\s+(.+?)\s{2,}\S+ (.*)$/i.exec(line);
    if (!match) continue;
    windows.push({
      id: parseInt(match[1]!, 16),
      desktop: Number(match[2]),
      pid: Number(match[3]),
      wmClass: match[4]!,
      title: match[5]!,
    });
  }
  return windows;
}

/** List the windows managed by the window manager, in mapping order */
export async function listX11Windows(): Promise<X11Window[]> {
  const { stdout } = await runTool('wmctrl', ['-l', '-p', '-x']);
  return parseWmctrlList(stdout);
}

/** Format a window id the way wmctrl -i and xprop/xwininfo -id expect it */
export function windowIdArg(id: number): string {
  return `0x${id.toString(16)}`;
}
