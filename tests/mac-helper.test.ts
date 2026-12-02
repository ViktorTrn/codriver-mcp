import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
  spawn: vi.fn(),
}));

vi.mock('node:fs', () => ({
  existsSync: vi.fn(),
  mkdirSync: vi.fn(),
  readFileSync: vi.fn(() => Buffer.from('// mac_helper.swift')),
  renameSync: vi.fn(),
  unlinkSync: vi.fn(),
  readdirSync: vi.fn(() => []),
  statSync: vi.fn(),
  utimesSync: vi.fn(),
}));

vi.mock('../src/modules/macos.js', () => ({
  hasSwiftToolchain: vi.fn(() => true),
}));

import { createHash } from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { existsSync, readdirSync, renameSync, statSync, unlinkSync, utimesSync } from 'node:fs';
import { basename } from 'node:path';
import { hasSwiftToolchain } from '../src/modules/macos.js';
import { MacHelper } from '../src/modules/mac-helper.js';

const mockExecFile = vi.mocked(execFile);
const mockSpawn = vi.mocked(spawn);
const mockExists = vi.mocked(existsSync);
const mockRename = vi.mocked(renameSync);
const mockUnlink = vi.mocked(unlinkSync);
const mockReaddir = vi.mocked(readdirSync);
const mockStat = vi.mocked(statSync);
const mockUtimes = vi.mocked(utimesSync);
const mockToolchain = vi.mocked(hasSwiftToolchain);

/** File name of the current helper: the cache key is the script's hash and the architecture */
const currentName = `mac-helper-${createHash('sha256').update('// mac_helper.swift').digest('hex').slice(0, 16)}-${process.arch}`;
const HOUR = 60 * 60 * 1000;

/**
 * The cache directory holds these files, last modified (or used) that long ago.
 * Paths are compared by their last part: the tests also run on Windows, where join() uses "\".
 */
function cacheFiles(ageByName: Record<string, number>) {
  mockReaddir.mockReturnValue(Object.keys(ageByName) as never);
  mockStat.mockImplementation(((path: string) => {
    const name = Object.keys(ageByName).find((candidate) => basename(path) === candidate);
    if (name === undefined) throw Object.assign(new Error(`ENOENT: ${path}`), { code: 'ENOENT' });
    return { mtimeMs: Date.now() - ageByName[name]! };
  }) as never);
}

const unlinkedNames = () => mockUnlink.mock.calls.map((call) => basename(String(call[0])));

/** Stand-in for the long-running helper: records the commands it gets and answers on demand */
class FakeHelper extends EventEmitter {
  stdin = { write: vi.fn(), on: vi.fn(), unref: vi.fn() };
  stdout = new PassThrough();
  unref = vi.fn();
  kill = vi.fn(() => {
    this.emit('exit', null, 'SIGTERM');
    return true;
  });

  get commands(): string[] {
    return this.stdin.write.mock.calls.map((call) => String(call[0]).trim());
  }

  answer(line: string): void {
    this.stdout.write(`${line}\n`);
  }
}

/** Make spawn hand out fresh fake helpers and collect them */
function fakeHelpers(): FakeHelper[] {
  const helpers: FakeHelper[] = [];
  mockSpawn.mockImplementation((() => {
    const helper = new FakeHelper();
    helpers.push(helper);
    return helper;
  }) as never);
  return helpers;
}

/** execFile: swiftc compiles (or fails), the compiled helper answers one-shot queries */
function execResults({ compile = null, query = { stdout: '' } }: {
  compile?: Error | null;
  query?: { stdout?: string; stderr?: string; error?: Error };
} = {}) {
  mockExecFile.mockImplementation(((command: string, ...rest: unknown[]) => {
    const callback = rest.at(-1) as (err: Error | null, result?: unknown) => void;
    if (command === 'swiftc') callback(compile, { stdout: '', stderr: compile ? 'error: boom' : '' });
    else callback(query.error ?? null, { stdout: query.stdout ?? '', stderr: query.stderr ?? '' });
  }) as never);
}

/** Wait until the helper at that index has received exactly these commands */
async function received(helpers: FakeHelper[], index: number, commands: string[]): Promise<void> {
  await vi.waitFor(() => expect(helpers[index]?.commands).toEqual(commands));
}

const swiftcCalls = () => mockExecFile.mock.calls.filter((call) => call[0] === 'swiftc');

describe('MacHelper', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    mockExists.mockReturnValue(false);
    mockToolchain.mockReturnValue(true);
    mockReaddir.mockReturnValue([] as never);
    execResults();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  describe('compiling', () => {
    it('should compile the helper once into the cache, in Swift 5 language mode', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const first = mac.send('click 100 200 left 1', 10);
      await received(helpers, 0, ['click 100 200 left 1']);
      helpers[0]!.answer('ok');
      await first;
      mockExists.mockReturnValue(true);
      await mac.query(['windows']);

      expect(swiftcCalls()).toHaveLength(1);
      const [, args, options] = swiftcCalls()[0]!;
      expect(args).toEqual([
        '-swift-version', '5', '-O', '-o',
        expect.stringMatching(/\.tmp$/),
        expect.stringMatching(/scripts[\\/]mac_helper\.swift$/),
      ]);
      expect((options as { timeout: number }).timeout).toBeGreaterThanOrEqual(60000);
      // Written under a temporary name and renamed, so a second server never runs a half-written binary
      const binary = mockRename.mock.calls[0]![1] as string;
      expect(mockRename).toHaveBeenCalledWith((args as string[])[4], binary);
      expect(binary).toMatch(/Library[\\/]Caches[\\/]codriver-mcp[\\/]mac-helper-[0-9a-f]{16}-\w+$/);
    });

    it('should use a cached helper without compiling, even without the Command Line Tools', async () => {
      const helpers = fakeHelpers();
      mockExists.mockReturnValue(true);
      mockToolchain.mockReturnValue(false);

      const done = new MacHelper().send('key 123 10747904 1', 70);
      await received(helpers, 0, ['key 123 10747904 1']);
      helpers[0]!.answer('ok');
      await done;

      expect(swiftcCalls()).toHaveLength(0);
    });

    it('should explain how to install Swift when there is neither a cached helper nor a toolchain', async () => {
      fakeHelpers();
      mockToolchain.mockReturnValue(false);

      await expect(new MacHelper().send('click 1 1 left 1', 10)).rejects.toThrow('xcode-select --install');

      expect(swiftcCalls()).toHaveLength(0);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should remove the partial binary of a failed compile and try again next time', async () => {
      const helpers = fakeHelpers();
      execResults({ compile: new Error('Command failed: swiftc') });
      const mac = new MacHelper();

      await expect(mac.send('click 1 1 left 1', 10)).rejects.toThrow('could not build');
      const partial = (swiftcCalls()[0]![1] as string[])[4];
      expect(mockUnlink).toHaveBeenCalledWith(partial);

      execResults();
      const done = mac.send('click 1 1 left 1', 10);
      await received(helpers, 0, ['click 1 1 left 1']);
      helpers[0]!.answer('ok');
      await done;
      expect(swiftcCalls()).toHaveLength(2);
    });

    describe('prepare', () => {
      it('should compile in the background at server start without starting the helper', async () => {
        fakeHelpers();

        new MacHelper().prepare();

        await vi.waitFor(() => expect(mockRename).toHaveBeenCalled());
        expect(mockSpawn).not.toHaveBeenCalled();
      });

      it('should swallow a failed compile, the first real call reports it', async () => {
        execResults({ compile: new Error('Command failed: swiftc') });

        expect(() => new MacHelper().prepare()).not.toThrow();
        await vi.waitFor(() => expect(swiftcCalls()).toHaveLength(1));
      });

      it.each(['linux', 'win32'])('should do nothing on %s', (platform) => {
        vi.stubGlobal('process', { ...process, platform });

        new MacHelper().prepare();

        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });
  });

  describe('cleaning up the cache', () => {
    it('should remove helpers unused for a day, but keep the current one and recently used ones', async () => {
      mockExists.mockReturnValue(true);
      cacheFiles({
        [currentName]: 30 * 24 * HOUR, // built long ago, still the current version
        'mac-helper-aaaaaaaaaaaaaaaa-arm64': 25 * HOUR, // an earlier version, unused
        'mac-helper-bbbbbbbbbbbbbbbb-arm64': 2 * HOUR, // another version, used by a server today
        'mac-helper-cccccccccccccccc-arm64.4711.tmp': 25 * HOUR, // left by an interrupted compile
        'mac-helper-dddddddddddddddd-x86_64.4712.tmp': 1 * HOUR, // a compile that may still run
        'notes.txt': 99 * 24 * HOUR, // not ours
      });

      await new MacHelper().query(['windows']);

      expect(unlinkedNames().sort()).toEqual(['mac-helper-aaaaaaaaaaaaaaaa-arm64', 'mac-helper-cccccccccccccccc-arm64.4711.tmp']);
    });

    it('should mark the current helper as used, so other CoDriver versions leave it alone', async () => {
      mockExists.mockReturnValue(true);

      await new MacHelper().query(['windows']);

      expect(mockUtimes).toHaveBeenCalledWith(expect.stringMatching(new RegExp(`[\\\\/]${currentName}$`)), expect.any(Date), expect.any(Date));
    });

    it('should clean up after building a new helper as well', async () => {
      cacheFiles({ 'mac-helper-aaaaaaaaaaaaaaaa-arm64': 48 * HOUR });

      await new MacHelper().query(['windows']);

      expect(swiftcCalls()).toHaveLength(1);
      expect(unlinkedNames()).toEqual(['mac-helper-aaaaaaaaaaaaaaaa-arm64']);
    });

    it('should clean up at server start', async () => {
      mockExists.mockReturnValue(true);
      cacheFiles({ 'mac-helper-aaaaaaaaaaaaaaaa-arm64': 48 * HOUR });

      new MacHelper().prepare();

      await vi.waitFor(() => expect(unlinkedNames()).toEqual(['mac-helper-aaaaaaaaaaaaaaaa-arm64']));
    });

    it('should never let cleaning up fail the call', async () => {
      mockExists.mockReturnValue(true);
      mockUtimes.mockImplementationOnce(() => {
        throw new Error('EPERM');
      });
      cacheFiles({ 'mac-helper-aaaaaaaaaaaaaaaa-arm64': 48 * HOUR, 'mac-helper-bbbbbbbbbbbbbbbb-arm64': 48 * HOUR });
      mockUnlink.mockImplementationOnce(() => {
        throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      });
      execResults({ query: { stdout: '[]' } });

      await expect(new MacHelper().query(['windows'])).resolves.toBe('[]');
      // The first file could not be removed; the second one still is
      expect(mockUnlink).toHaveBeenCalledTimes(2);

      mockReaddir.mockImplementationOnce(() => {
        throw new Error('EACCES');
      });
      await expect(new MacHelper().query(['windows'])).resolves.toBe('[]');
    });
  });

  describe('request (an answer from the long-running helper)', () => {
    it('should return what the helper answers after ok, in turn with the events', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const click = mac.send('click 1 1 left 1', 10);
      const active = mac.request('active');
      await received(helpers, 0, ['click 1 1 left 1']);
      helpers[0]!.answer('ok');
      await received(helpers, 0, ['click 1 1 left 1', 'active']);
      helpers[0]!.answer('ok {"id":91,"title":"Unbenannt","processName":"TextEdit"}');

      await expect(click).resolves.toBeUndefined();
      await expect(active).resolves.toBe('{"id":91,"title":"Unbenannt","processName":"TextEdit"}');
    });

    it('should reject with the reason the helper gives', async () => {
      const helpers = fakeHelpers();

      const active = new MacHelper().request('active');
      await received(helpers, 0, ['active']);
      helpers[0]!.answer('error the focused window cannot be read (AX error -25204)');

      await expect(active).rejects.toThrow('AX error -25204');
    });

    it('should give up after the timeout the caller asks for', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();

      const outcome = new MacHelper().request('active', 3000).then(() => null, (error: Error) => error);
      await received(helpers, 0, ['active']);
      await vi.advanceTimersByTimeAsync(3000);
      vi.useRealTimers();

      expect((await outcome)?.message).toContain('did not answer');
      expect(helpers[0]!.kill).toHaveBeenCalled();
    });

    // A type command carries the text, a password perhaps; base64 is no secret
    it('should name only the command, not its arguments, when the helper does not answer', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const secret = Buffer.from('hunter2', 'utf8').toString('base64');

      const outcome = new MacHelper().send(`type ${secret} 0`, 10).then(() => null, (error: Error) => error);
      await received(helpers, 0, [`type ${secret} 0`]);
      await vi.advanceTimersByTimeAsync(10_000);
      vi.useRealTimers();

      const message = (await outcome)?.message ?? '';
      expect(message).toContain('did not answer "type"');
      expect(message).not.toContain(secret);
    });
  });

  // Lookups that only add information must not wait for a compile, a start or another command
  describe('isIdle and wake', () => {
    it('should be idle only while the helper runs with nothing to do', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();
      expect(mac.isIdle()).toBe(false);

      const click = mac.send('click 1 1 left 1', 10);
      expect(mac.isIdle()).toBe(false);
      await received(helpers, 0, ['click 1 1 left 1']);
      expect(mac.isIdle()).toBe(false);
      helpers[0]!.answer('ok');
      await click;

      expect(mac.isIdle()).toBe(true);
    });

    it('should start the helper in the background without a command, at most once in 30 s', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      mac.wake();
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      expect(helpers[0]!.commands).toEqual([]);
      expect(mac.isIdle()).toBe(true);

      // Ended (say, after a timeout): the next wake within 30 s does not start it again
      helpers[0]!.emit('exit', null, 'SIGTERM');
      mac.wake();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(helpers).toHaveLength(1);
    });
  });

  describe('send (long-running helper for events)', () => {
    it('should resolve once the helper answers ok', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const done = mac.send('scroll 5 5 -3 0', 10);
      await received(helpers, 0, ['scroll 5 5 -3 0']);
      helpers[0]!.answer('ok');

      await expect(done).resolves.toBeUndefined();
      expect(mockSpawn).toHaveBeenCalledWith(expect.stringMatching(/mac-helper-/), [], expect.objectContaining({ stdio: ['pipe', 'pipe', 'ignore'] }));
    });

    it('should reject with the reason the helper gives', async () => {
      const helpers = fakeHelpers();

      const done = new MacHelper().send('teleport 1 2', 0);
      await received(helpers, 0, ['teleport 1 2']);
      helpers[0]!.answer('error unknown command teleport');

      await expect(done).rejects.toThrow('unknown command teleport');
    });

    it('should send the next command only after the previous one is answered', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const first = mac.send('click 1 1 left 1', 10);
      const second = mac.send('click 2 2 left 9', 10);
      await received(helpers, 0, ['click 1 1 left 1']);

      helpers[0]!.answer('ok');
      await expect(first).resolves.toBeUndefined();
      await received(helpers, 0, ['click 1 1 left 1', 'click 2 2 left 9']);
      helpers[0]!.answer('error clicks must be 1 or 2');

      await expect(second).rejects.toThrow('clicks must be 1 or 2');
      expect(mockSpawn).toHaveBeenCalledTimes(1);
    });

    it('should start a command\'s timeout only when it is written, not while it waits its turn', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const long = mac.send('key 125 10485760 100', 7000);
      const short = mac.send('click 1 1 left 1', 10);
      await received(helpers, 0, ['key 125 10485760 100']);
      // The key repeat takes its 7 s; the queued click must not time out meanwhile
      await vi.advanceTimersByTimeAsync(7000);
      expect(helpers[0]!.kill).not.toHaveBeenCalled();

      helpers[0]!.answer('ok');
      await long;
      await received(helpers, 0, ['key 125 10485760 100', 'click 1 1 left 1']);
      helpers[0]!.answer('ok');
      await expect(short).resolves.toBeUndefined();
    });

    it('should give up on a helper that does not answer, and start a new one for the next command', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const outcome = mac.send('key 125 10485760 3', 210).then(() => null, (error: Error) => error);
      await received(helpers, 0, ['key 125 10485760 3']);
      await vi.advanceTimersByTimeAsync(210 + 5000);
      vi.useRealTimers();

      expect((await outcome)?.message).toContain('did not answer');
      expect(helpers[0]!.kill).toHaveBeenCalled();

      const next = mac.send('click 4 4 left 1', 10);
      await received(helpers, 1, ['click 4 4 left 1']);
      helpers[1]!.answer('ok');
      await next;
    });

    it('should ignore a late answer from a helper that was already given up', async () => {
      vi.useFakeTimers();
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const stuck = mac.send('drag 0 0 10 10', 300).catch(() => {});
      await received(helpers, 0, ['drag 0 0 10 10']);
      await vi.advanceTimersByTimeAsync(300 + 5000);
      vi.useRealTimers();
      await stuck;

      const next = mac.send('click 5 5 left 1', 10);
      await received(helpers, 1, ['click 5 5 left 1']);
      helpers[0]!.answer('ok'); // the old helper's answer arrives late
      await new Promise((resolve) => setTimeout(resolve, 20));
      helpers[1]!.answer('error clicks must be 1 or 2');

      await expect(next).rejects.toThrow('clicks must be 1 or 2');
    });

    it('should fail the running command when the helper ends, and start a new one next time', async () => {
      const helpers = fakeHelpers();
      const mac = new MacHelper();

      const lost = mac.send('drag 0 0 10 10', 300);
      await received(helpers, 0, ['drag 0 0 10 10']);
      helpers[0]!.emit('exit', null, 'SIGSEGV');
      await expect(lost).rejects.toThrow('macOS helper ended (SIGSEGV)');

      const next = mac.send('click 3 3 left 1', 10);
      await received(helpers, 1, ['click 3 3 left 1']);
      helpers[1]!.answer('ok');
      await next;
    });

    it('should look for the binary again when it cannot be started', async () => {
      const helpers = fakeHelpers();
      mockExists.mockReturnValue(true);
      const mac = new MacHelper();

      const failing = mac.send('click 1 1 left 1', 10);
      await vi.waitFor(() => expect(helpers).toHaveLength(1));
      helpers[0]!.emit('error', Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }));
      await expect(failing).rejects.toThrow('ENOENT');

      // The cache was wiped meanwhile: the next command compiles again
      mockExists.mockReturnValue(false);
      const next = mac.send('click 1 1 left 1', 10);
      await received(helpers, 1, ['click 1 1 left 1']);
      helpers[1]!.answer('ok');
      await next;
      expect(swiftcCalls()).toHaveLength(1);
    });

    it('should not keep the server alive', async () => {
      const helpers = fakeHelpers();

      const done = new MacHelper().send('click 1 1 left 1', 10);
      await received(helpers, 0, ['click 1 1 left 1']);
      helpers[0]!.answer('ok');
      await done;

      expect(helpers[0]!.unref).toHaveBeenCalled();
      expect(helpers[0]!.stdin.unref).toHaveBeenCalled();
    });
  });

  describe('query (one-shot run of the helper)', () => {
    it('should run the compiled helper with the arguments and return what it prints', async () => {
      fakeHelpers();
      execResults({ query: { stdout: '[{"title":"Desktop"}]\n' } });

      const stdout = await new MacHelper().query(['windows']);

      expect(stdout).toBe('[{"title":"Desktop"}]\n');
      const run = mockExecFile.mock.calls.find((call) => call[0] !== 'swiftc')!;
      expect(run[0]).toMatch(/mac-helper-[0-9a-f]{16}-\w+$/);
      expect(run[1]).toEqual(['windows']);
      // A fresh process reads the current state; the long-running helper is not involved
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should pass text arguments on as they are', async () => {
      execResults({ query: { stdout: 'focused\n' } });

      await new MacHelper().query(['activate', 'Mail — Posteingang "neu"\nzwei Zeilen']);

      const run = mockExecFile.mock.calls.find((call) => call[0] !== 'swiftc')!;
      expect(run[1]).toEqual(['activate', 'Mail — Posteingang "neu"\nzwei Zeilen']);
    });

    it('should allow 10 s and the default output size unless asked for more', async () => {
      execResults({ query: { stdout: '[]' } });

      await new MacHelper().query(['windows']);

      const run = mockExecFile.mock.calls.find((call) => call[0] !== 'swiftc')!;
      expect(run[2]).toEqual({ timeout: 10_000 });
    });

    it('should give a query more time and room for its output when asked', async () => {
      execResults({ query: { stdout: '[]' } });

      await new MacHelper().query(['ui', '10'], { timeoutMs: 30_000, maxBuffer: 10 * 1024 * 1024 });

      const run = mockExecFile.mock.calls.find((call) => call[0] !== 'swiftc')!;
      expect(run[2]).toEqual({ timeout: 30_000, maxBuffer: 10 * 1024 * 1024 });
    });

    it('should pass notes the helper prints on stderr on to the server log', async () => {
      const log = vi.spyOn(console, 'error').mockImplementation(() => {});
      execResults({ query: { stdout: '[]', stderr: 'mac_helper: tree truncated after 2000 elements\n' } });

      await new MacHelper().query(['ui', '10']);

      expect(log).toHaveBeenCalledWith('mac_helper: tree truncated after 2000 elements');
      log.mockRestore();
    });

    it('should look for the binary again when it has disappeared', async () => {
      mockExists.mockReturnValue(true);
      execResults({ query: { error: Object.assign(new Error('spawn ENOENT'), { code: 'ENOENT' }) } });
      const mac = new MacHelper();

      await expect(mac.query(['windows'])).rejects.toThrow('ENOENT');

      mockExists.mockReturnValue(false);
      execResults({ query: { stdout: '[]' } });
      await expect(mac.query(['windows'])).resolves.toBe('[]');
      expect(swiftcCalls()).toHaveLength(1);
    });
  });
});
