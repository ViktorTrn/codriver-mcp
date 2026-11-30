/**
 * MacHelper Module
 * macOS: runs CoDriver's Swift helper (scripts/mac_helper.swift), compiled once with swiftc into
 * the user's cache and reused, keyed by a hash of the script.
 *
 * Two ways to use it:
 * - send(): mouse and arrow-key events go to one long-running instance, one command per line
 *   over stdin and one answer per line back. Well under a millisecond per command, where a
 *   swift -e snippet cost about 0.2 s (measured on macOS 27.2).
 * - query(): window list and app activation run a fresh instance per call (about 40 ms). A
 *   long-running process would see a stale frontmost app: AppKit refreshes it only on turns of
 *   the main run loop, which a helper waiting on stdin never makes (measured).
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs';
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

type Helper = ChildProcessByStdio<Writable, Readable, null>;

interface Pending {
  resolve: () => void;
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
  send(command: string, durationMs: number): Promise<void> {
    const result = this.queue.then(() => this.write(command, durationMs));
    this.queue = result.catch(() => {});
    return result;
  }

  /** Run the helper once with these arguments and return what it prints */
  async query(args: string[]): Promise<string> {
    const binary = await this.compiled();
    try {
      const { stdout } = await execFileAsync(binary, args, { timeout: QUERY_TIMEOUT_MS });
      return stdout;
    } catch (error) {
      this.forgetMissingBinary(error);
      throw error;
    }
  }

  private async write(command: string, durationMs: number): Promise<void> {
    const child = await this.helper();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A helper that does not answer is stuck: end it, the next command starts a fresh one
        this.stop(child, new Error(`CoDriver: the macOS helper did not answer "${command}".`));
      }, durationMs + ANSWER_TIMEOUT_MS);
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
    if (existsSync(binary)) return binary;

    // Without the Command Line Tools, swiftc would open an install dialog that takes the focus
    if (!hasSwiftToolchain()) {
      throw new Error(
        'CoDriver needs the Swift toolchain for mouse input, arrow keys and window listing on macOS. ' +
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
    if (line === 'ok') {
      pending.resolve();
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

export const macHelper = new MacHelper();
