/**
 * MacHelper Module
 * macOS: runs CoDriver's Swift helper (scripts/mac_helper.swift), compiled once with swiftc into
 * the user's cache and reused, keyed by a hash of the script.
 *
 * Two ways to use it:
 * - send(): mouse events, arrow keys, modifier releases and typed text go to one long-running
 *   instance, one command per line over stdin and one answer per line back. Well under a
 *   millisecond per command, where a swift -e snippet cost about 0.2 s (measured on macOS 27.2).
 *   request() asks the same instance for an answer: the active window, through the
 *   Accessibility API, which stays fresh there.
 * - query(): window list, app activation and the accessibility tree run a fresh instance per call
 *   (about 40 ms to start). A long-running process would see a stale frontmost app: AppKit
 *   refreshes it only on turns of the main run loop, which a helper waiting on stdin never makes
 *   (measured: after unlocking the screen it still reported loginwindow, where the Accessibility
 *   API in the same process reported Terminal at once).
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hasSwiftToolchain } from './macos.js';

const execFileAsync = promisify(execFile);

const SCRIPT = fileURLToPath(new URL('../../scripts/mac_helper.swift', import.meta.url));

/** Compiling with an empty Swift module cache took 24 to 36 s on macOS 27.2 */
const COMPILE_TIMEOUT_MS = 180_000;

/** How long an answer may take on top of the command's own pauses */
const ANSWER_TIMEOUT_MS = 5_000;

/** How long a one-shot query may run */
const QUERY_TIMEOUT_MS = 10_000;

/** How long wake() waits after it started the helper before it starts it again, however it went */
const RESTART_PAUSE_MS = 30_000;

/**
 * Helpers of other script versions, and leftovers of interrupted compiles, are removed once
 * unused for this long. Not at once: two CoDriver versions may run side by side (an npm install
 * and a checkout), and each would otherwise delete the other's helper and rebuild its own.
 */
const UNUSED_FOR_MS = 24 * 60 * 60 * 1000;

/** Files this module writes into the cache directory: helpers and their partial compiles */
const HELPER_FILE = /^mac-helper-[0-9a-f]{16}-\w+(?:\.\d+\.tmp)?$/;

type Helper = ChildProcessByStdio<Writable, Readable, null>;

/** Limits of a one-shot query */
export interface QueryOptions {
  /** How long it may run; 10 s by default */
  timeoutMs?: number;
  /** Bytes of output it may print; Node's default (1 MiB) otherwise */
  maxBuffer?: number;
}

interface Pending {
  /** With what the helper answered after "ok", empty for events */
  resolve: (payload: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class MacHelper {
  private binary: Promise<string> | null = null;
  private child: Helper | null = null;
  /** The command written to the helper and not yet answered; there is never more than one */
  private pending: Pending | null = null;
  /** Commands run one after another, so each one's timeout starts when it is written */
  private queue: Promise<unknown> = Promise.resolve();
  /** Commands queued or running */
  private queued = 0;
  /** When wake() last started the helper (performance.now(), which no clock change moves) */
  private wokenAt = Number.NEGATIVE_INFINITY;

  /** Compile in the background at server start, so the first click does not wait for it */
  prepare(): void {
    if (process.platform !== 'darwin') return;
    // A failure is reported by the first real call
    this.compiled().catch(() => {});
  }

  /**
   * Run one event command in the long-running helper; resolves once its events are posted.
   * durationMs is how long the command pauses between its events (drag steps, key repeats).
   */
  async send(command: string, durationMs: number): Promise<void> {
    await this.enqueue(command, durationMs + ANSWER_TIMEOUT_MS);
  }

  /** Ask the long-running helper a question ("active"); resolves with its answer */
  request(command: string, timeoutMs = ANSWER_TIMEOUT_MS): Promise<string> {
    return this.enqueue(command, timeoutMs);
  }

  /**
   * Whether the helper is running and has nothing to do, so a request would be answered at once.
   * Lookups that only add information (the active window around input) ask first instead of
   * waiting for a compile, a start or another command, and call wake() when it is not running.
   */
  isIdle(): boolean {
    return this.child !== null && this.queued === 0;
  }

  /**
   * Start the helper in the background unless it runs or wake() started it less than
   * RESTART_PAUSE_MS ago, however that went: a helper that cannot be built must not be compiled
   * again on every click. Commands the user asked for always try at once.
   */
  wake(): void {
    if (this.child || performance.now() - this.wokenAt < RESTART_PAUSE_MS) return;
    this.wokenAt = performance.now();
    this.helper().catch(() => {});
  }

  /** Write a command once the previous one is answered, so each one's timeout starts when it is written */
  private enqueue(command: string, timeoutMs: number): Promise<string> {
    this.queued++;
    const result = this.queue
      .then(() => this.write(command, timeoutMs))
      .finally(() => this.queued--);
    this.queue = result.catch(() => {});
    return result;
  }

  /**
   * Run the helper once with these arguments and return what it prints. A query with a large
   * answer (the accessibility tree) asks for more time and a larger output buffer.
   */
  async query(args: string[], { timeoutMs = QUERY_TIMEOUT_MS, maxBuffer }: QueryOptions = {}): Promise<string> {
    const binary = await this.compiled();
    try {
      const { stdout, stderr } = await execFileAsync(binary, args, {
        timeout: timeoutMs,
        ...(maxBuffer !== undefined ? { maxBuffer } : {}),
      });
      // Notes such as a truncated tree; the answer itself is on stdout
      if (stderr.trim()) console.error(stderr.trim());
      return stdout;
    } catch (error) {
      this.forgetMissingBinary(error);
      throw error;
    }
  }

  private async write(command: string, timeoutMs: number): Promise<string> {
    const child = await this.helper();
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A helper that does not answer is stuck: end it, the next command starts a fresh one. Only
        // the command's name: the arguments of type are the text, a password perhaps
        this.stop(child, new Error(`CoDriver: the macOS helper did not answer "${command.split(' ')[0]}".`));
      }, timeoutMs);
      this.pending = { resolve, reject, timer };
      child.stdin.write(`${command}\n`);
    });
  }

  /** Path of the compiled helper, built on first use */
  private compiled(): Promise<string> {
    this.binary ??= this.compile().catch((error: unknown) => {
      // Try again on the next call
      this.binary = null;
      throw error;
    });
    return this.binary;
  }

  private async compile(): Promise<string> {
    const hash = createHash('sha256').update(readFileSync(SCRIPT)).digest('hex').slice(0, 16);
    const dir = join(homedir(), 'Library', 'Caches', 'codriver-mcp');
    const binary = join(dir, `mac-helper-${hash}-${process.arch}`);
    if (existsSync(binary)) {
      markUsed(binary);
      removeUnused(dir, binary);
      return binary;
    }

    // Without the Command Line Tools, swiftc would open an install dialog that takes the focus
    if (!hasSwiftToolchain()) {
      throw new Error(
        'CoDriver needs the Swift toolchain for mouse input, typing, arrow keys and window listing on macOS. ' +
        'Install the Command Line Tools with: xcode-select --install'
      );
    }

    mkdirSync(dir, { recursive: true });
    // Renamed into place when complete, so a second server never runs a half-written binary
    const partial = `${binary}.${process.pid}.tmp`;
    try {
      // Swift 5 language mode: the script is not written for Swift 6 strict concurrency
      await execFileAsync('swiftc', ['-swift-version', '5', '-O', '-o', partial, SCRIPT], { timeout: COMPILE_TIMEOUT_MS });
    } catch (error) {
      try {
        unlinkSync(partial);
      } catch {
        // Nothing was written
      }
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`CoDriver could not build its macOS helper: ${message}`);
    }
    renameSync(partial, binary);
    removeUnused(dir, binary);
    return binary;
  }

  /** A binary that cannot be started any more (cache wiped) is looked for, and built, again */
  private forgetMissingBinary(error: unknown): void {
    if ((error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') this.binary = null;
  }

  /** The running helper, started on first use */
  private async helper(): Promise<Helper> {
    if (this.child) return this.child;
    const binary = await this.compiled();
    if (this.child) return this.child;

    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    // Lines from a helper that was given up must not answer the next helper's command
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (this.child === child) this.answer(line);
    });
    child.once('error', (error) => {
      this.forgetMissingBinary(error);
      this.gone(child, new Error(`CoDriver: the macOS helper failed: ${error.message}`));
    });
    child.once('exit', (code, signal) =>
      this.gone(child, new Error(`CoDriver: the macOS helper ended (${signal ?? `code ${code}`}).`)));
    // The helper may be gone while a command is on its way
    child.stdin.on('error', () => {});
    // It ends itself when our end of stdin closes; it must not keep the server alive
    child.unref();
    (child.stdin as { unref?: () => void }).unref?.();
    (child.stdout as { unref?: () => void }).unref?.();
    this.child = child;
    return child;
  }

  private answer(line: string): void {
    const pending = this.pending;
    if (!pending) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (line === 'ok' || line.startsWith('ok ')) {
      pending.resolve(line.slice('ok '.length));
    } else {
      pending.reject(new Error(`CoDriver: ${line.replace(/^error /, '')}`));
    }
  }

  private stop(child: Helper, error: Error): void {
    this.gone(child, error);
    child.kill();
  }

  /** Fail the unanswered command; the next one starts a new helper */
  private gone(child: Helper, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

/** Record that a server uses this helper; its modification time tells other versions it is in use */
function markUsed(binary: string): void {
  try {
    const now = new Date();
    utimesSync(binary, now, now);
  } catch {
    // Only a hint for the cleanup of other versions
  }
}

/** Remove helpers and partial compiles in the cache that have not been used for a day */
function removeUnused(dir: string, current: string): void {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  const now = Date.now();
  for (const name of names) {
    const path = join(dir, name);
    if (path === current || !HELPER_FILE.test(name)) continue;
    try {
      if (now - statSync(path).mtimeMs > UNUSED_FOR_MS) unlinkSync(path);
    } catch {
      // Gone meanwhile, or not ours to remove: the cleanup must never fail a call
    }
  }
}

export const macHelper = new MacHelper();
