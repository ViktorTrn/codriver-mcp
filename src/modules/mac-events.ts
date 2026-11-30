/**
 * MacEvents Module
 * macOS: posts mouse and arrow-key events through a long-running Swift helper
 * (scripts/cgevents.swift), one command per line over stdin, one answer per line back.
 *
 * The helper is compiled once with swiftc into the user's cache and reused, keyed by a hash of
 * the script. Per command this costs well under a millisecond, where a swift -e snippet cost
 * about 0.2 s, and an empty Swift module cache no longer makes clicks time out.
 */

import { execFile, spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hasSwiftToolchain } from './macos.js';

const execFileAsync = promisify(execFile);

const SCRIPT = fileURLToPath(new URL('../../scripts/cgevents.swift', import.meta.url));

/** Compiling with an empty Swift module cache took 24 to 36 s on macOS 27.2 */
const COMPILE_TIMEOUT_MS = 180_000;

/** How long an answer may take on top of the command's own pauses */
const ANSWER_TIMEOUT_MS = 5_000;

type Helper = ChildProcessByStdio<Writable, Readable, null>;

interface Waiting {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

export class MacEvents {
  private binary: Promise<string> | null = null;
  private child: Helper | null = null;
  private waiting: Waiting[] = [];

  /** Compile in the background at server start, so the first click does not wait for it */
  prepare(): void {
    if (process.platform !== 'darwin') return;
    // A failure is reported by the first real command
    this.compiled().catch(() => {});
  }

  /**
   * Run one command; resolves once the helper has posted its events.
   * durationMs is how long the command pauses between its events (drag steps, key repeats).
   */
  async send(command: string, durationMs: number): Promise<void> {
    const child = await this.helper();
    return new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A helper that does not answer is stuck: end it, the next command starts a fresh one
        this.stop(child, new Error(`CoDriver: the macOS event helper did not answer "${command}".`));
      }, durationMs + ANSWER_TIMEOUT_MS);
      this.waiting.push({ resolve, reject, timer });
      child.stdin.write(`${command}\n`);
    });
  }

  /** Path of the compiled helper, built on first use */
  private compiled(): Promise<string> {
    this.binary ??= this.compile().catch((error: unknown) => {
      // Try again on the next command
      this.binary = null;
      throw error;
    });
    return this.binary;
  }

  private async compile(): Promise<string> {
    const hash = createHash('sha256').update(readFileSync(SCRIPT)).digest('hex').slice(0, 16);
    const dir = join(homedir(), 'Library', 'Caches', 'codriver-mcp');
    const binary = join(dir, `cgevents-${hash}-${process.arch}`);
    if (existsSync(binary)) return binary;

    // Without the Command Line Tools, swiftc would open an install dialog that takes the focus
    if (!hasSwiftToolchain()) {
      throw new Error(
        'CoDriver needs the Swift toolchain for mouse input and arrow keys on macOS. ' +
        'Install the Command Line Tools with: xcode-select --install'
      );
    }

    mkdirSync(dir, { recursive: true });
    // Renamed into place when complete, so a second server never runs a half-written binary
    const partial = `${binary}.${process.pid}.tmp`;
    try {
      await execFileAsync('swiftc', ['-O', '-o', partial, SCRIPT], { timeout: COMPILE_TIMEOUT_MS });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw new Error(`CoDriver could not build its macOS event helper: ${message}`);
    }
    renameSync(partial, binary);
    return binary;
  }

  /** The running helper, started on first use */
  private async helper(): Promise<Helper> {
    if (this.child) return this.child;
    const binary = await this.compiled();
    // Another command may have started it while this one waited for the compiler
    if (this.child) return this.child;

    const child = spawn(binary, [], { stdio: ['pipe', 'pipe', 'ignore'] });
    createInterface({ input: child.stdout }).on('line', (line) => this.answer(line));
    child.once('error', (error) => this.gone(child, new Error(`CoDriver: the macOS event helper failed: ${error.message}`)));
    child.once('exit', (code, signal) =>
      this.gone(child, new Error(`CoDriver: the macOS event helper ended (${signal ?? `code ${code}`}).`)));
    // The helper may be gone while a command is on its way
    child.stdin.on('error', () => {});
    // It ends itself when our end of stdin closes; it must not keep the server alive
    child.unref();
    (child.stdin as { unref?: () => void }).unref?.();
    (child.stdout as { unref?: () => void }).unref?.();
    this.child = child;
    return child;
  }

  /** The helper answers in the order the commands came */
  private answer(line: string): void {
    const next = this.waiting.shift();
    if (!next) return;
    clearTimeout(next.timer);
    if (line === 'ok') {
      next.resolve();
    } else {
      next.reject(new Error(`CoDriver: ${line.replace(/^error /, '')}`));
    }
  }

  private stop(child: Helper, error: Error): void {
    this.gone(child, error);
    child.kill();
  }

  /** Fail every unanswered command; the next one starts a new helper */
  private gone(child: Helper, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    for (const waiting of this.waiting.splice(0)) {
      clearTimeout(waiting.timer);
      waiting.reject(error);
    }
  }
}

export const macEvents = new MacEvents();
