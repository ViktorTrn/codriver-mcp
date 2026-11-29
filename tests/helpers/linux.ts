/**
 * Shared helpers for the Linux tests: a fake Linux session and shell commands routed by name.
 */

import { vi } from 'vitest';

type Session = 'x11' | 'wayland' | 'none';

const SESSION_ENV: Record<Session, Record<string, string>> = {
  x11: { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: '', DISPLAY: ':0' },
  // A Wayland session also exposes XWayland through DISPLAY
  wayland: { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: 'wayland-0', DISPLAY: ':0' },
  none: { XDG_SESSION_TYPE: '', WAYLAND_DISPLAY: '', DISPLAY: '' },
};

/**
 * Pretend to run on Linux in the given session, whatever the host is (CI has no display).
 * Undo with vi.unstubAllGlobals().
 */
export function stubLinux(session: Session = 'x11', extra: Record<string, unknown> = {}): void {
  vi.stubGlobal('process', {
    ...process,
    platform: 'linux',
    env: { ...process.env, ...SESSION_ENV[session] },
    ...extra,
  });
}

/** Error as execFile reports a failed command: exit code, or 'ENOENT' for a missing binary */
export function exitError(code: number | string, stderr = ''): Error {
  return Object.assign(new Error(`Command failed with ${code}`), { code, stderr });
}

/** Answer of a fake command: its stdout, or the error it fails with */
export type Responder = string | Error | ((args: string[]) => string | Error);

/**
 * Route execFile calls by command name. Commands without a responder behave like a
 * binary that is not installed.
 */
export function mockCommands(
  mockExecFile: { mockImplementation: (impl: never) => unknown },
  responders: Record<string, Responder>,
): void {
  mockExecFile.mockImplementation(((cmd: string, args: string[], ...rest: unknown[]) => {
    const cb = rest.at(-1) as (err: Error | null, result?: { stdout: string; stderr: string }) => void;
    const responder = responders[cmd] ?? exitError('ENOENT');
    const result = typeof responder === 'function' ? responder(args) : responder;
    if (result instanceof Error) cb(result);
    else cb(null, { stdout: result, stderr: '' });
    return undefined;
  }) as never);
}

/** Arguments of every call to the given command, in call order */
export function callsOf(mockExecFile: { mock: { calls: unknown[][] } }, cmd: string): string[][] {
  return mockExecFile.mock.calls.filter((call) => call[0] === cmd).map((call) => call[1] as string[]);
}
