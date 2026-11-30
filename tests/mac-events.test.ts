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
  readFileSync: vi.fn(() => Buffer.from('// cgevents.swift')),
  renameSync: vi.fn(),
}));

vi.mock('../src/modules/macos.js', () => ({
  hasSwiftToolchain: vi.fn(() => true),
}));

import { execFile, spawn } from 'node:child_process';
import { existsSync, renameSync } from 'node:fs';
import { hasSwiftToolchain } from '../src/modules/macos.js';
import { MacEvents } from '../src/modules/mac-events.js';

const mockExecFile = vi.mocked(execFile);
const mockSpawn = vi.mocked(spawn);
const mockExists = vi.mocked(existsSync);
const mockRename = vi.mocked(renameSync);
const mockToolchain = vi.mocked(hasSwiftToolchain);

/** Stand-in for the running helper: records the commands it gets and answers on demand */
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

/** swiftc succeeds, or fails with the given error */
function compileResult(error: Error | null = null) {
  mockExecFile.mockImplementation(((...args: unknown[]) => {
    const callback = args.at(-1) as (err: Error | null, result?: unknown) => void;
    callback(error, { stdout: '', stderr: error ? 'error: boom' : '' });
  }) as never);
}

/** Wait until the helper has received the given commands */
async function received(helpers: FakeHelper[], index: number, commands: string[]): Promise<void> {
  await vi.waitFor(() => expect(helpers[index]?.commands).toEqual(commands));
}

describe('MacEvents', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'darwin' });
    mockExists.mockReturnValue(false);
    mockToolchain.mockReturnValue(true);
    compileResult();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('should compile the helper once into the cache and run every command through it', async () => {
    const helpers = fakeHelpers();
    const events = new MacEvents();

    const first = events.send('click 100 200 left 1', 10);
    await received(helpers, 0, ['click 100 200 left 1']);
    helpers[0]!.answer('ok');
    await first;

    mockExists.mockReturnValue(true);
    const second = events.send('scroll 5 5 -3 0', 10);
    await received(helpers, 0, ['click 100 200 left 1', 'scroll 5 5 -3 0']);
    helpers[0]!.answer('ok');
    await second;

    expect(mockExecFile).toHaveBeenCalledTimes(1);
    const [command, args, options] = mockExecFile.mock.calls[0]!;
    expect(command).toBe('swiftc');
    expect(args).toEqual(['-O', '-o', expect.stringMatching(/\.tmp$/), expect.stringMatching(/scripts[\\/]cgevents\.swift$/)]);
    expect((options as { timeout: number }).timeout).toBeGreaterThanOrEqual(60000);
    // Written under a temporary name and renamed, so a second server never runs a half-written binary
    const binary = mockRename.mock.calls[0]![1] as string;
    expect(mockRename).toHaveBeenCalledWith((args as string[])[2], binary);
    expect(binary).toMatch(/Library[\\/]Caches[\\/]codriver-mcp[\\/]cgevents-[0-9a-f]{16}-\w+$/);
    expect(mockSpawn).toHaveBeenCalledTimes(1);
    expect(mockSpawn).toHaveBeenCalledWith(binary, [], expect.objectContaining({ stdio: ['pipe', 'pipe', 'ignore'] }));
  });

  it('should run a cached helper without compiling, even without the Command Line Tools', async () => {
    const helpers = fakeHelpers();
    mockExists.mockReturnValue(true);
    mockToolchain.mockReturnValue(false);

    const done = new MacEvents().send('key 123 10747904 1', 70);
    await received(helpers, 0, ['key 123 10747904 1']);
    helpers[0]!.answer('ok');
    await done;

    expect(mockExecFile).not.toHaveBeenCalled();
  });

  it('should reject with the reason the helper gives', async () => {
    const helpers = fakeHelpers();

    const done = new MacEvents().send('teleport 1 2', 0);
    await received(helpers, 0, ['teleport 1 2']);
    helpers[0]!.answer('error unknown command teleport');

    await expect(done).rejects.toThrow('unknown command teleport');
  });

  it('should match the answers to the commands in order', async () => {
    const helpers = fakeHelpers();
    const events = new MacEvents();

    const first = events.send('click 1 1 left 1', 10);
    const second = events.send('click 2 2 left 9', 10);
    await received(helpers, 0, ['click 1 1 left 1', 'click 2 2 left 9']);
    helpers[0]!.answer('ok');
    helpers[0]!.answer('error clicks must be 1 or 2');

    await expect(first).resolves.toBeUndefined();
    await expect(second).rejects.toThrow('clicks must be 1 or 2');
    expect(mockSpawn).toHaveBeenCalledTimes(1);
  });

  it('should fail unanswered commands when the helper ends, and start a new one next time', async () => {
    const helpers = fakeHelpers();
    const events = new MacEvents();

    const lost = events.send('drag 0 0 10 10', 300);
    await received(helpers, 0, ['drag 0 0 10 10']);
    helpers[0]!.emit('exit', null, 'SIGSEGV');
    await expect(lost).rejects.toThrow('event helper ended (SIGSEGV)');

    const next = events.send('click 3 3 left 1', 10);
    await received(helpers, 1, ['click 3 3 left 1']);
    helpers[1]!.answer('ok');
    await next;
    expect(mockSpawn).toHaveBeenCalledTimes(2);
  });

  it('should give up on a helper that does not answer, and start a new one next time', async () => {
    // Fake timers before send(), so its answer timeout is one of them
    vi.useFakeTimers();
    const helpers = fakeHelpers();
    const events = new MacEvents();

    const outcome = events.send('key 125 10485760 3', 210).then(() => null, (error: Error) => error);
    await received(helpers, 0, ['key 125 10485760 3']);
    await vi.advanceTimersByTimeAsync(210 + 5000);
    vi.useRealTimers();

    expect((await outcome)?.message).toContain('did not answer');
    expect(helpers[0]!.kill).toHaveBeenCalled();

    const next = events.send('click 4 4 left 1', 10);
    await received(helpers, 1, ['click 4 4 left 1']);
    helpers[1]!.answer('ok');
    await next;
  });

  it('should explain how to install Swift when there is neither a cached helper nor a toolchain', async () => {
    fakeHelpers();
    mockToolchain.mockReturnValue(false);

    await expect(new MacEvents().send('click 1 1 left 1', 10)).rejects.toThrow('xcode-select --install');

    expect(mockExecFile).not.toHaveBeenCalled();
    expect(mockSpawn).not.toHaveBeenCalled();
  });

  it('should try compiling again after a failed compile', async () => {
    const helpers = fakeHelpers();
    compileResult(new Error('Command failed: swiftc'));
    const events = new MacEvents();

    await expect(events.send('click 1 1 left 1', 10)).rejects.toThrow('could not build');

    compileResult();
    const done = events.send('click 1 1 left 1', 10);
    await received(helpers, 0, ['click 1 1 left 1']);
    helpers[0]!.answer('ok');
    await done;
    expect(mockExecFile).toHaveBeenCalledTimes(2);
  });

  it('should not keep the server alive', async () => {
    const helpers = fakeHelpers();

    const done = new MacEvents().send('click 1 1 left 1', 10);
    await received(helpers, 0, ['click 1 1 left 1']);
    helpers[0]!.answer('ok');
    await done;

    expect(helpers[0]!.unref).toHaveBeenCalled();
    expect(helpers[0]!.stdin.unref).toHaveBeenCalled();
  });

  describe('prepare', () => {
    it('should compile in the background at server start without starting the helper', async () => {
      fakeHelpers();

      new MacEvents().prepare();

      await vi.waitFor(() => expect(mockRename).toHaveBeenCalled());
      expect(mockExecFile).toHaveBeenCalledWith('swiftc', expect.any(Array), expect.anything(), expect.any(Function));
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('should swallow a failed compile, the first real command reports it', async () => {
      compileResult(new Error('Command failed: swiftc'));

      expect(() => new MacEvents().prepare()).not.toThrow();
      await vi.waitFor(() => expect(mockExecFile).toHaveBeenCalled());
    });

    it.each(['linux', 'win32'])('should do nothing on %s', (platform) => {
      vi.stubGlobal('process', { ...process, platform });

      new MacEvents().prepare();

      expect(mockExecFile).not.toHaveBeenCalled();
    });
  });
});
