import { describe, it, expect, vi, beforeEach, afterEach, afterAll } from 'vitest';

vi.mock('../src/modules/input-controller.js', () => ({
  inputController: { click: vi.fn(), type: vi.fn(), key: vi.fn() },
}));

vi.mock('../src/modules/window-manager.js', () => ({
  windowManager: { getActiveWindow: vi.fn() },
}));

vi.mock('../src/modules/accessibility.js', () => ({
  accessibilityReader: {
    locateRef: vi.fn(async () => ({ point: [500, 600], element: { role: 'text field', name: 'Suche' } })),
  },
}));

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createServer } from '../src/server.js';
import { inputController } from '../src/modules/input-controller.js';
import { windowManager } from '../src/modules/window-manager.js';
import { accessibilityReader } from '../src/modules/accessibility.js';

const mockActive = vi.mocked(windowManager.getActiveWindow);
const DIALOG = { id: 1, title: 'Tastenkürzelbefehl' };
const TERMINAL = { id: 2, title: 'Terminal - vtl@mint: ~' };

/** Each test gets its own server: the remembered window is per server */
async function connect() {
  const client = new Client({ name: 'test', version: '1.0.0' });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await createServer().connect(serverTransport);
  await client.connect(clientTransport);
  clients.push(client);
  return async (name: string, args: Record<string, unknown>) => {
    const result = await client.callTool({ name, arguments: args });
    const text = (result.content as Array<{ text: string }>)[0]!.text;
    return { text, isError: result.isError === true };
  };
}

const clients: Client[] = [];

afterAll(async () => {
  await Promise.all(clients.map((client) => client.close()));
});

describe('desktop_key', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // On Windows a desktop switch reports how long it waited for its end
  it('should pass on what the key press reports', async () => {
    const call = await connect();
    vi.mocked(inputController.key).mockResolvedValueOnce('Waited 0.9 s until the desktop switch was complete.');

    const { text } = await call('desktop_key', { key: 'ctrl+win+right' });

    expect(text).toBe('Pressed: ctrl+win+right\nWaited 0.9 s until the desktop switch was complete.');
  });

  // A fraction would press a whole number of times but wait for a desktop between two
  it('should refuse a repeat that is not a whole number', async () => {
    const call = await connect();

    const { isError } = await call('desktop_key', { key: 'ctrl+win+right', repeat: 2.5 });

    expect(isError).toBe(true);
    expect(inputController.key).not.toHaveBeenCalled();
  });

  it('should report a plain key press alone', async () => {
    const call = await connect();

    const { text } = await call('desktop_key', { key: 'enter' });

    expect(text).toBe('Pressed: enter');
  });
});

describe('desktop_type active window check', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  // The lookup is cheap everywhere: two xdotool calls on Linux, one helper command on Windows and
  // on macOS (Accessibility API in the long-running helper)
  describe.each(['linux', 'win32', 'darwin'])('%s', (platform) => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform });
    });

    it('should name the window that received the text', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(DIALOG);

      const { text, isError } = await call('desktop_type', { text: 'hello' });

      expect(isError).toBe(false);
      expect(text).toBe('Typed: "hello" into "Tastenkürzelbefehl"');
      expect(inputController.type).toHaveBeenCalledWith({ text: 'hello', slowly: false });
    });

    it('should stay quiet while the same window keeps the focus', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(DIALOG);

      await call('desktop_key', { key: 'ctrl+a' });
      const { text } = await call('desktop_type', { text: 'hello' });

      expect(text).toBe('Typed: "hello" into "Tastenkürzelbefehl"');
    });

    it('should note a window change since the previous action, and still type', async () => {
      const call = await connect();
      mockActive.mockResolvedValueOnce(TERMINAL); // after desktop_key
      mockActive.mockResolvedValue(DIALOG);

      await call('desktop_key', { key: 'enter' });
      const { text, isError } = await call('desktop_type', { text: 'hello' });

      expect(isError).toBe(false);
      expect(text).toContain(
        'Note: the active window changed since the previous action: "Terminal - vtl@mint: ~" -> "Tastenkürzelbefehl".',
      );
      expect(inputController.type).toHaveBeenCalled();
    });

    it('should look up the active window around input only if the helper can answer at once', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(DIALOG);

      await call('desktop_key', { key: 'enter' });
      await call('desktop_type', { text: 'hello' });

      // After the key, before and after typing; never waiting for a helper that is starting or
      // busy, since tracking only adds information
      expect(mockActive).toHaveBeenCalledTimes(3);
      for (const [options] of mockActive.mock.calls) expect(options).toEqual({ ifIdle: true });
    });

    it('should wait for the active window when expectWindow depends on it', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(DIALOG);

      await call('desktop_type', { text: 'hello', expectWindow: 'Tastenkürzel' });

      expect(mockActive.mock.calls[0]).toEqual([{ ifIdle: false }]);
    });

    it('should not note a change on the first action of a session', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(DIALOG);

      const { text } = await call('desktop_type', { text: 'hello' });

      expect(text).not.toContain('Note:');
    });

    it('should warn when the active window changes while typing', async () => {
      const call = await connect();
      mockActive.mockResolvedValueOnce(DIALOG); // before typing
      mockActive.mockResolvedValueOnce(TERMINAL); // after typing

      const { text, isError } = await call('desktop_type', { text: 'hello' });

      expect(isError).toBe(false);
      expect(text).toContain(
        'Warning: the active window changed while typing: "Tastenkürzelbefehl" -> "Terminal - vtl@mint: ~".',
      );
    });

    it('should describe a missing active window', async () => {
      const call = await connect();
      mockActive.mockResolvedValueOnce(DIALOG);
      mockActive.mockResolvedValueOnce(null);

      const { text } = await call('desktop_type', { text: 'hello' });

      expect(text).toContain('"Tastenkürzelbefehl" -> no window');
    });

    it('should type without any note when the lookup fails', async () => {
      const call = await connect();
      mockActive.mockRejectedValue(new Error('xdotool is not installed'));

      const { text, isError } = await call('desktop_type', { text: 'hello' });

      expect(isError).toBe(false);
      expect(text).toBe('Typed: "hello"');
      expect(inputController.type).toHaveBeenCalled();
    });

    it('should type when expectWindow matches, ignoring case', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(DIALOG);

      const { isError } = await call('desktop_type', { text: 'hello', expectWindow: 'tastenkürzel' });

      expect(isError).toBe(false);
      expect(inputController.type).toHaveBeenCalled();
    });

    it('should refuse to type into another window than expectWindow', async () => {
      const call = await connect();
      mockActive.mockResolvedValue(TERMINAL);

      const { text, isError } = await call('desktop_type', { text: 'hello', expectWindow: 'Tastenkürzel' });

      expect(isError).toBe(true);
      expect(text).toBe(
        'Error: Nothing typed. Expected "Tastenkürzel", but the active window is "Terminal - vtl@mint: ~".',
      );
      expect(inputController.type).not.toHaveBeenCalled();
    });

    // AutoCAD MEP's file dialog in front of the drawing that expectWindow names. Typing stays
    // refused, since an unexpected "Save changes?" would take typed letters as its shortcuts,
    // but the refusal says whose window it is and how to type into it
    it('should name the window a refused one belongs to, and how to type into it', async () => {
      const call = await connect();
      mockActive.mockResolvedValue({ id: 7, title: 'Datei auswählen', owner: 'AutoCAD MEP 2027 - [Zeichnung1.dwg]' });

      const { text, isError } = await call('desktop_type', { text: 'C:\\Plan.dwg', expectWindow: 'autocad mep' });

      expect(isError).toBe(true);
      expect(text).toBe(
        'Error: Nothing typed. Expected "autocad mep", but the active window is "Datei auswählen", which belongs to ' +
          '"AutoCAD MEP 2027 - [Zeichnung1.dwg]". To type into it, pass part of its own title as expectWindow.',
      );
      expect(inputController.type).not.toHaveBeenCalled();
    });

    it('should name the owner without the hint when it is not the expected window either', async () => {
      const call = await connect();
      mockActive.mockResolvedValue({ id: 7, title: 'Speichern unter', owner: 'Editor' });

      const { text } = await call('desktop_type', { text: 'hello', expectWindow: 'Tastenkürzel' });

      expect(text).toBe(
        'Error: Nothing typed. Expected "Tastenkürzel", but the active window is "Speichern unter", which belongs to "Editor".',
      );
    });

    it('should refuse expectWindow when the active window cannot be determined', async () => {
      const call = await connect();
      mockActive.mockRejectedValue(new Error('xdotool is not installed'));

      const { text, isError } = await call('desktop_type', { text: 'hello', expectWindow: 'Tastenkürzel' });

      expect(isError).toBe(true);
      expect(text).toContain('the active window could not be determined (xdotool is not installed)');
      expect(inputController.type).not.toHaveBeenCalled();
    });

    // Tool calls can run in parallel: the reason must be the one of the call's own lookup
    it('should name the reason of its own failed lookup when two calls fail at once', async () => {
      const call = await connect();
      const lookups: Array<(error: Error) => void> = [];
      mockActive.mockImplementation(() => new Promise((_, reject) => lookups.push(reject)));

      const first = call('desktop_type', { text: 'a', expectWindow: 'Tastenkürzel' });
      const second = call('desktop_type', { text: 'b', expectWindow: 'Tastenkürzel' });
      await vi.waitFor(() => expect(lookups).toHaveLength(2));
      lookups[0]!(new Error('first reason'));
      lookups[1]!(new Error('second reason'));

      expect((await first).text).toContain('could not be determined (first reason)');
      expect((await second).text).toContain('could not be determined (second reason)');
    });
  });

  // macOS names the app, and a window that the window list does not show comes without an ID
  describe('macOS', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
    });

    it('should tell two windows without an ID apart by title and app', async () => {
      const call = await connect();
      mockActive.mockResolvedValueOnce({ title: '', processName: 'TextEdit' }); // after desktop_key
      mockActive.mockResolvedValue({ title: '', processName: 'Finder' });

      await call('desktop_key', { key: 'enter' });
      const { text } = await call('desktop_type', { text: 'hello' });

      expect(text).toContain('Note: the active window changed since the previous action: "" (TextEdit) -> "" (Finder).');
    });

    // Pairing with the window list can fail for one of two lookups; a changed title alone (the
    // spinner) must not then count as another window, only another app
    it('should go by the app where only one of two windows has an ID', async () => {
      const call = await connect();
      mockActive.mockResolvedValueOnce({ id: 3, title: '~/Coding — ◑ claude', processName: 'Terminal' }); // before
      mockActive.mockResolvedValueOnce({ title: '~/Coding — ◐ claude', processName: 'Terminal' }); // after

      const { text } = await call('desktop_type', { text: 'hello' });

      expect(text).not.toContain('Warning:');
    });

    it('should go by the ID where both windows have one, also when the title changed', async () => {
      const call = await connect();
      // Terminal shows a spinner in its title that changes every second (measured)
      mockActive.mockResolvedValueOnce({ id: 3, title: '~/Coding — ◑ claude', processName: 'Terminal' });
      mockActive.mockResolvedValue({ id: 3, title: '~/Coding — ◐ claude', processName: 'Terminal' });

      await call('desktop_key', { key: 'enter' });
      const { text } = await call('desktop_type', { text: 'hello' });

      expect(text).not.toContain('Note:');
    });

    // Spotlight has the keyboard focus in front of the document that expectWindow names: a window
    // without a title of the process Siri (measured on 27.2)
    it('should name the app of a focused window without a title when refusing', async () => {
      const call = await connect();
      mockActive.mockResolvedValue({ id: 34, title: '', processName: 'Siri' });

      const { text, isError } = await call('desktop_type', { text: 'hello', expectWindow: 'Tab M. A.' });

      expect(isError).toBe(true);
      expect(text).toBe('Error: Nothing typed. Expected "Tab M. A.", but the active window is "" (Siri).');
      expect(inputController.type).not.toHaveBeenCalled();
    });

    it('should name the app of the window that received the text', async () => {
      const call = await connect();
      mockActive.mockResolvedValue({ id: 91, title: 'Unbenannt', processName: 'TextEdit' });

      const { text } = await call('desktop_type', { text: 'hello', expectWindow: 'Unbenannt' });

      expect(text).toBe('Typed: "hello" into "Unbenannt" (TextEdit)');
    });
  });
});

describe('desktop_type with a ref', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('should click the ref where its window lies now, then type, and pass the note on', async () => {
    const call = await connect();
    mockActive.mockResolvedValue(DIALOG);
    vi.mocked(accessibilityReader.locateRef).mockResolvedValueOnce({
      point: [451, 581], element: { role: 'text field', name: 'Suche' } as never,
      note: 'The window moved by (-279, 133) since desktop_read_ui; its refs were taken at their new place.',
    });

    const { text, isError } = await call('desktop_type', { text: 'hello', ref: 'ref_1' });

    expect(isError).toBe(false);
    expect(inputController.click).toHaveBeenCalledWith({ coordinate: [451, 581] });
    expect(text).toContain('Clicked ref_1 and typed: "hello"');
    expect(text).toContain('moved by (-279, 133)');
  });

  it('should type nothing when the ref\'s window cannot be reached', async () => {
    const call = await connect();
    vi.mocked(accessibilityReader.locateRef).mockRejectedValueOnce(
      new Error('The window of ref_1 is no longer on screen (closed, minimized or on another Space).'),
    );

    const { text, isError } = await call('desktop_type', { text: 'hello', ref: 'ref_1' });

    expect(isError).toBe(true);
    expect(text).toContain('no longer on screen');
    expect(inputController.click).not.toHaveBeenCalled();
    expect(inputController.type).not.toHaveBeenCalled();
  });
});

describe('activity indicator', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.stubGlobal('process', { ...process, platform: 'win32' });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  /** Server with an indicator that records what it is told */
  async function connectWithIndicator() {
    const events: string[] = [];
    const indicator = { begin: () => events.push('begin'), end: () => events.push('end') };
    const client = new Client({ name: 'test', version: '1.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await createServer({ indicator }).connect(serverTransport);
    await client.connect(clientTransport);
    clients.push(client);
    return { client, events };
  }

  it('should frame a tool call with begin and end', async () => {
    const { client, events } = await connectWithIndicator();
    vi.mocked(inputController.key).mockImplementation(async () => {
      events.push('key');
    });

    await client.callTool({ name: 'desktop_key', arguments: { key: 'enter' } });

    expect(events).toEqual(['begin', 'key', 'end']);
  });

  it('should end the activity when the tool fails', async () => {
    const { client, events } = await connectWithIndicator();
    vi.mocked(inputController.key).mockRejectedValue(new Error('Unknown key "hyper"'));

    const result = await client.callTool({ name: 'desktop_key', arguments: { key: 'hyper+v' } });

    expect(result.isError).toBe(true);
    expect(events).toEqual(['begin', 'end']);
  });
});
