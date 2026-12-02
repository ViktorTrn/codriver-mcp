/**
 * WinHelper Module
 * Windows: runs CoDriver's C# helper (scripts/win_helper.cs) in one long-running, hidden
 * Windows PowerShell, compiled once by Add-Type when the server starts.
 *
 * Window list, active window, focus, monitors, screenshots, UI Automation, the cursor and typed
 * text go to it as one command per line over stdin, one answer per line back. A window list takes about 15 ms there,
 * where a fresh PowerShell per call cost about 0.7 s (measured on Windows 11), because every
 * call started powershell.exe (0.17 s) and compiled its C# again.
 */

import { spawn } from 'node:child_process';
import type { ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { PS_FLAGS, PS_UTF8_OUTPUT, escapePowerShell } from './powershell.js';

const SOURCE = fileURLToPath(new URL('../../scripts/win_helper.cs', import.meta.url));

/**
 * Compiles the helper and runs it. The C# is read by the command, not passed in it: a script
 * file would be subject to the execution policy, and the source would not fit the 32,767
 * characters of a Windows command line.
 */
const BOOTSTRAP = PS_UTF8_OUTPUT + [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes',
  `Add-Type -TypeDefinition ([IO.File]::ReadAllText('${escapePowerShell(SOURCE)}')) ` +
    '-ReferencedAssemblies System, System.Drawing, UIAutomationClient, UIAutomationTypes, WindowsBase',
  '[CoDriverWinHelper]::Run()',
].join('\n');

/** Starting and compiling took about 0.4 s on Windows 11; antivirus scans can add a lot */
const STARTUP_TIMEOUT_MS = 60_000;

/** How long an answer may take unless the caller says otherwise */
export const DEFAULT_TIMEOUT_MS = 15_000;

/** How long wake() waits after a failed start before it tries again */
const RESTART_PAUSE_MS = 30_000;

/** How much of the helper's error output to keep for the message when it cannot start */
const STDERR_LIMIT = 4_000;

type Helper = ChildProcessByStdio<Writable, Readable, Readable>;

interface Pending {
  resolve: (payload: string) => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

interface Starting {
  resolve: () => void;
  reject: (error: Error) => void;
  timer: NodeJS.Timeout;
}

const encode = (arg: string): string => Buffer.from(arg, 'utf8').toString('base64');

/** First lines of PowerShell's error output, on one line */
function summarize(stderr: string): string {
  return stderr
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 3)
    .join(' ');
}

export class WinHelper {
  private child: Helper | null = null;
  /** Resolves with the running helper once it has said "ready" */
  private started: Promise<Helper> | null = null;
  private starting: Starting | null = null;
  /** The command written to the helper and not yet answered; there is never more than one */
  private pending: Pending | null = null;
  /** Commands run one after another, so each one's timeout starts when it is written */
  private queue: Promise<unknown> = Promise.resolve();
  /** Commands queued or running */
  private queued = 0;
  /** When the last start began (performance.now(), which no clock change moves) */
  private startedAt = Number.NEGATIVE_INFINITY;

  /** Start and compile in the background at server start, so the first tool call does not wait */
  prepare(): void {
    if (process.platform !== 'win32') return;
    // A failure is reported by the first real call
    this.wake();
  }

  /**
   * Start the helper in the background unless it runs, is starting, or a start began less than
   * RESTART_PAUSE_MS ago, however it went. For lookups that only add information: they must not
   * start a PowerShell on every click where it cannot start (Constrained Language Mode) or keeps
   * being ended (antivirus). Commands the user asked for (request) always try at once.
   */
  wake(): void {
    if (this.started || performance.now() - this.startedAt < RESTART_PAUSE_MS) return;
    this.helper().catch(() => {});
  }

  /**
   * Whether the helper is running and has nothing to do, so a command would be answered at once.
   * Lookups that only add information (the active window around input) ask first instead of
   * waiting for a start or a long UI Automation read, and call wake() when it is not running.
   */
  isIdle(): boolean {
    return this.child !== null && this.starting === null && this.queued === 0;
  }

  /** Run one command in the helper and return what its answer carries after "ok" */
  request(command: string, args: string[] = [], timeoutMs: number = DEFAULT_TIMEOUT_MS): Promise<string> {
    const line = [command, ...args.map(encode)].join(' ');
    this.queued++;
    const result = this.queue
      .then(() => this.write(command, line, timeoutMs))
      .finally(() => this.queued--);
    this.queue = result.catch(() => {});
    return result;
  }

  private async write(command: string, line: string, timeoutMs: number): Promise<string> {
    const started = this.helper();
    // A command waits for this start now: its timeout keeps the process alive, as the command's
    // own timeout does; a start in the background (prepare, wake) does not
    this.starting?.timer.ref();
    const child = await started;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => {
        // A helper that does not answer is stuck: end it, the next command starts a fresh one
        this.stop(child, new Error(`CoDriver: the Windows helper did not answer "${command}".`));
      }, timeoutMs);
      this.pending = { resolve, reject, timer };
      child.stdin.write(`${line}\n`);
    });
  }

  /** The running helper, started on first use */
  private helper(): Promise<Helper> {
    if (!this.started) {
      const started = this.start();
      this.started = started;
      // Whatever made it fail (spawn throws for EPERM, for one), the next command tries again
      started.catch(() => {
        if (this.started === started) this.started = null;
      });
    }
    return this.started;
  }

  private start(): Promise<Helper> {
    this.startedAt = performance.now();
    return new Promise<Helper>((resolve, reject) => {
      const child = spawn('powershell', [...PS_FLAGS, BOOTSTRAP], {
        stdio: ['pipe', 'pipe', 'pipe'],
        // No console window when the server runs under Claude Desktop
        windowsHide: true,
      });
      this.child = child;

      let stderr = '';
      child.stderr.setEncoding?.('utf8');
      child.stderr.on('data', (chunk: string | Buffer) => {
        if (stderr.length < STDERR_LIMIT) stderr += String(chunk);
      });

      const timer = setTimeout(() => {
        this.stop(child, new Error('CoDriver: the Windows helper did not get ready.'));
      }, STARTUP_TIMEOUT_MS);
      // A start in the background must not keep the server alive once the client is gone;
      // write() refs the timer when a command waits for the start
      timer.unref();
      this.starting = {
        resolve: () => resolve(child),
        reject,
        timer,
      };

      // Lines from a helper that was given up must not answer the next helper's command
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (this.child === child) this.receive(line);
      });
      child.once('error', (error) =>
        this.gone(child, new Error(`CoDriver could not start its Windows helper: ${error.message}`)));
      child.once('exit', (code, signal) => {
        const reason = signal ?? `code ${code}`;
        const details = summarize(stderr);
        this.gone(child, this.starting
          ? new Error(`CoDriver could not start its Windows helper (${reason})${details ? `: ${details}` : ''}`)
          : new Error(`CoDriver: the Windows helper ended (${reason}).`));
      });
      // The helper may be gone while a command is on its way
      child.stdin.on('error', () => {});
      // It ends itself when our end of stdin closes; it must not keep the server alive
      child.unref();
      (child.stdin as { unref?: () => void }).unref?.();
      (child.stdout as { unref?: () => void }).unref?.();
      (child.stderr as { unref?: () => void }).unref?.();
    });
  }

  private receive(line: string): void {
    const starting = this.starting;
    if (starting) {
      // PowerShell may print warnings before the helper runs
      if (line !== 'ready') return;
      this.starting = null;
      clearTimeout(starting.timer);
      starting.resolve();
      return;
    }

    const pending = this.pending;
    if (!pending) return;
    const ok = line === 'ok' || line.startsWith('ok ');
    // Anything else on stdout (a native component printing) would shift every later answer
    if (!ok && !line.startsWith('error ')) return;
    this.pending = null;
    clearTimeout(pending.timer);
    if (ok) {
      pending.resolve(line.slice(3));
    } else {
      pending.reject(new Error(`CoDriver: ${line.slice('error '.length)}`));
    }
  }

  private stop(child: Helper, error: Error): void {
    this.gone(child, error);
    child.kill();
  }

  /** Fail what waits on this helper; the next command starts a new one */
  private gone(child: Helper, error: Error): void {
    if (this.child !== child) return;
    this.child = null;
    this.started = null;

    const starting = this.starting;
    this.starting = null;
    if (starting) {
      clearTimeout(starting.timer);
      starting.reject(error);
    }

    const pending = this.pending;
    this.pending = null;
    if (pending) {
      clearTimeout(pending.timer);
      pending.reject(error);
    }
  }
}

export const winHelper = new WinHelper();
