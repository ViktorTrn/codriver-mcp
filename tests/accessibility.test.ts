import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Mock child_process
vi.mock('node:child_process', () => ({
  execFile: vi.fn(),
}));

// Windows reads UI Automation in the long-running C# helper
vi.mock('../src/modules/win-helper.js', () => ({
  winHelper: { request: vi.fn() },
}));

// macOS reads the AX tree in the compiled Swift helper and finds titled windows in the window list
vi.mock('../src/modules/mac-helper.js', () => ({
  macHelper: { query: vi.fn() },
}));

vi.mock('../src/modules/window-manager.js', () => ({
  windowManager: { listWindows: vi.fn(), windowFrame: vi.fn() },
}));

import { execFile } from 'node:child_process';
import { AccessibilityReader } from '../src/modules/accessibility.js';
import { winHelper } from '../src/modules/win-helper.js';
import { macHelper } from '../src/modules/mac-helper.js';
import { windowManager } from '../src/modules/window-manager.js';
import { callsOf, exitError, mockCommands, stubLinux } from './helpers/linux.js';

const mockExecFile = vi.mocked(execFile);
const mockRequest = vi.mocked(winHelper.request);
const mockQuery = vi.mocked(macHelper.query);
const mockListWindows = vi.mocked(windowManager.listWindows);
const mockWindowFrame = vi.mocked(windowManager.windowFrame);

/** Answer the Windows helper's uia command with this tree */
function mockUiaResponse(tree: unknown) {
  mockRequest.mockResolvedValue(JSON.stringify(tree));
}

/** Answer the macOS helper's ui query with this tree */
function mockMacTree(tree: unknown) {
  mockQuery.mockResolvedValue(JSON.stringify(tree));
}

/** On-screen windows as the macOS window list reports them, frontmost first */
function macWin(id: number, title: string, processName: string) {
  return { id, title, processName, x: 100, y: 100, width: 600, height: 400, isFocused: processName === 'Terminal' };
}

const MAC_WINDOWS = [
  macWin(1142, '~/Coding/CoDriver-MCP — claude', 'Terminal'),
  macWin(1043, 'Tab M. A. - 2.rtf', 'TextEdit'),
  macWin(1050, 'Notizen.rtf', 'TextEdit'),
  macWin(71, 'page.tsx — MASY', 'Visual Studio Code'),
  macWin(72, 'notes.md — AI-Ethics', 'Code - Insiders'),
];

/** The arguments of the first ui query */
const uiArgs = () => mockQuery.mock.calls[0]![0];

/** How execFile rejects when the helper ends with this exit code and reason on stderr */
function helperError(code: number, stderr: string) {
  return Object.assign(new Error('Command failed: mac-helper'), { code, stderr: `${stderr}\n` });
}

// Sample raw tree (the shape of the macOS helper, Windows UIA and Linux AT-SPI output)
const sampleTreeMacOS = [
  {
    role: 'AXWindow',
    title: 'My App',
    description: null,
    value: null,
    enabled: true,
    position: [0, 25],
    size: [1920, 1055],
    children: [
      {
        role: 'AXToolbar',
        title: 'Toolbar',
        description: null,
        value: null,
        enabled: true,
        position: [0, 25],
        size: [1920, 38],
        children: [
          {
            role: 'AXButton',
            title: 'Save',
            description: 'Save document',
            value: null,
            enabled: true,
            position: [100, 30],
            size: [80, 28],
            children: [],
          },
          {
            role: 'AXButton',
            title: 'Open',
            description: null,
            value: null,
            enabled: false,
            position: [200, 30],
            size: [80, 28],
            children: [],
          },
        ],
      },
      {
        role: 'AXTextField',
        title: 'Search',
        description: 'Search field',
        value: 'hello',
        enabled: true,
        position: [500, 30],
        size: [200, 28],
        children: [],
      },
      {
        role: 'AXStaticText',
        title: null,
        description: 'Status',
        value: 'Ready',
        enabled: null,
        position: [0, 1050],
        size: [1920, 30],
        children: [],
      },
    ],
  },
];

// Windows UIA-style tree (same shape, different role names)
const sampleTreeWindows = [
  {
    role: 'Window',
    title: 'My App',
    description: null,
    value: null,
    enabled: true,
    position: [0, 0],
    size: [1920, 1080],
    children: [
      {
        role: 'ToolBar',
        title: 'Toolbar',
        description: null,
        value: null,
        enabled: true,
        position: [0, 0],
        size: [1920, 38],
        children: [
          {
            role: 'Button',
            title: 'Save',
            description: 'Save document',
            value: null,
            enabled: true,
            position: [100, 5],
            size: [80, 28],
            children: [],
          },
          {
            role: 'Button',
            title: 'Open',
            description: null,
            value: null,
            enabled: false,
            position: [200, 5],
            size: [80, 28],
            children: [],
          },
        ],
      },
      {
        role: 'Edit',
        title: 'Search',
        description: 'Search field',
        value: 'hello',
        enabled: true,
        position: [500, 5],
        size: [200, 28],
        children: [],
      },
      {
        role: 'Text',
        title: null,
        description: 'Status',
        value: 'Ready',
        enabled: true,
        position: [0, 1050],
        size: [1920, 30],
        children: [],
      },
    ],
  },
];

// AT-SPI tree as printed by scripts/atspi_tree.py for a GTK window (same shape, AT-SPI role names)
const sampleTreeLinux = [
  {
    role: 'frame',
    title: 'My App',
    description: null,
    value: null,
    enabled: true,
    position: [939, 402],
    size: [661, 465],
    children: [
      {
        role: 'filler',
        title: null,
        description: null,
        value: null,
        enabled: true,
        position: [942, 426],
        size: [655, 438],
        children: [
          {
            role: 'push button',
            title: 'Save',
            description: 'Save document',
            value: null,
            enabled: true,
            position: [950, 430],
            size: [80, 28],
            children: [],
          },
          {
            role: 'check box',
            title: 'Wrap lines',
            description: null,
            value: 'checked',
            enabled: false,
            position: [1040, 430],
            size: [120, 28],
            children: [],
          },
          {
            role: 'entry',
            title: 'Search',
            description: null,
            value: 'hello',
            enabled: true,
            position: [1170, 430],
            size: [200, 28],
            children: [],
          },
          {
            role: 'label',
            title: 'Ready',
            description: null,
            value: null,
            enabled: true,
            position: [942, 840],
            size: [655, 24],
            children: [],
          },
          {
            // GTK page tabs have no position of their own
            role: 'page tab',
            title: 'Untitled 1',
            description: null,
            value: null,
            enabled: true,
            position: null,
            size: null,
            children: [],
          },
        ],
      },
    ],
  },
];

describe('AccessibilityReader', () => {
  let reader: AccessibilityReader;

  beforeEach(() => {
    vi.clearAllMocks();
    reader = new AccessibilityReader();
  });

  describe('macOS (Swift helper, AX)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'darwin' });
      // clearAllMocks keeps queued Once answers, which would leak into the next test
      mockQuery.mockReset();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('readUI', () => {
      it('should parse the helper output into a UIElement tree with refs', async () => {
        mockMacTree(sampleTreeMacOS);

        const elements = await reader.readUI();

        expect(elements).toHaveLength(1);
        expect(elements[0].ref).toBe('ref_6');
        expect(elements[0].role).toBe('window');
        expect(elements[0].name).toBe('My App');
        expect(elements[0].children).toBeDefined();
      });

      it('should assign unique refs to all elements (depth-first)', async () => {
        mockMacTree(sampleTreeMacOS);

        const elements = await reader.readUI();

        const refs: string[] = [];
        const collectRefs = (els: typeof elements) => {
          for (const el of els) {
            refs.push(el.ref);
            if (el.children) collectRefs(el.children);
          }
        };
        collectRefs(elements);

        expect(new Set(refs).size).toBe(refs.length);
        expect(refs.length).toBe(6);
      });

      it('should convert AX roles to friendly names', async () => {
        mockMacTree(sampleTreeMacOS);

        const elements = await reader.readUI();

        expect(elements[0].role).toBe('window');
        expect(elements[0].children![0].role).toBe('toolbar');
        expect(elements[0].children![0].children![0].role).toBe('button');
        expect(elements[0].children![1].role).toBe('textfield');
      });

      it('should filter for interactive elements only', async () => {
        mockMacTree(sampleTreeMacOS);

        const elements = await reader.readUI({ filter: 'interactive' });

        const allRoles: string[] = [];
        const collectRoles = (els: typeof elements) => {
          for (const el of els) {
            allRoles.push(el.role);
            if (el.children) collectRoles(el.children);
          }
        };
        collectRoles(elements);

        expect(allRoles).not.toContain('text');
        expect(allRoles).toContain('button');
        expect(allRoles).toContain('textfield');
      });

      it('should handle empty tree', async () => {
        mockMacTree([]);

        const elements = await reader.readUI();
        expect(elements).toHaveLength(0);
      });
    });

    describe('getElementByRef / getElementCenter', () => {
      it('should cache elements and return by ref', async () => {
        mockMacTree(sampleTreeMacOS);
        await reader.readUI();

        const saveBtn = reader.getElementByRef('ref_1');
        expect(saveBtn).toBeDefined();
        expect(saveBtn!.role).toBe('button');
        expect(saveBtn!.name).toBe('Save');
      });

      it('should calculate element center from bounds', async () => {
        mockMacTree(sampleTreeMacOS);
        await reader.readUI();

        const center = reader.getElementCenter('ref_1');
        expect(center).toBeDefined();
        expect(center![0]).toBe(140);
        expect(center![1]).toBe(44);
      });

      it('should return undefined for unknown ref', async () => {
        mockMacTree(sampleTreeMacOS);
        await reader.readUI();

        expect(reader.getElementByRef('ref_999')).toBeUndefined();
        expect(reader.getElementCenter('ref_999')).toBeUndefined();
      });
    });

    describe('locateRef', () => {
      // The Zielscheibe as the helper read it on 2026-12-02: button A1 in a window whose root
      // carries its window list ID. Viktor then dragged the window from (441, 63) to (162, 196).
      const board = [{
        role: 'AXWindow', title: 'CoDriver Zielscheibe', description: null, value: null, enabled: true,
        position: [441, 63], size: [640, 432], windowId: 1902,
        children: [{
          role: 'AXButton', title: null, description: 'A1', value: null, enabled: true,
          position: [714, 432], size: [32, 32], children: [],
        }],
      }];
      const AT_READ = { x: 441, y: 63, width: 640, height: 432 };

      beforeEach(() => {
        mockWindowFrame.mockReset();
        mockMacTree(board);
      });

      it('should take the element where it was read while its window stays put', async () => {
        mockWindowFrame.mockResolvedValue(AT_READ);
        await reader.readUI();

        const located = await reader.locateRef('ref_1');

        expect(located.point).toEqual([730, 448]);
        expect(located.element.name).toBe('A1');
        expect(located.note).toBeUndefined();
        // Once at the read, once before the click
        expect(mockWindowFrame.mock.calls).toEqual([[1902], [1902]]);
      });

      it('should follow a window that moved since the read, and say so', async () => {
        mockWindowFrame.mockResolvedValueOnce(AT_READ).mockResolvedValueOnce({ ...AT_READ, x: 162, y: 196 });
        await reader.readUI();

        const located = await reader.locateRef('ref_1');

        // Where A1 lay after the move: CoDriver's next read found it at (451, 581)
        expect(located.point).toEqual([451, 581]);
        expect(located.note).toContain('moved by (-279, 133)');
      });

      it('should refuse a window that is no longer on screen', async () => {
        mockWindowFrame.mockResolvedValueOnce(AT_READ).mockResolvedValueOnce(null);
        await reader.readUI();

        await expect(reader.locateRef('ref_1')).rejects.toThrow('no longer on screen');
      });

      it('should refuse a window that changed its size, since its elements may have moved within it', async () => {
        mockWindowFrame.mockResolvedValueOnce(AT_READ).mockResolvedValueOnce({ ...AT_READ, width: 800 });
        await reader.readUI();

        await expect(reader.locateRef('ref_1')).rejects.toThrow('changed its size since desktop_read_ui (640x432, now 800x432)');
      });

      it('should take the element where it was read when the check fails, and say so', async () => {
        mockWindowFrame.mockResolvedValueOnce(AT_READ).mockRejectedValueOnce(new Error('the helper ended'));
        await reader.readUI();

        const located = await reader.locateRef('ref_1');

        expect(located.point).toEqual([730, 448]);
        expect(located.note).toContain('could not be checked (the helper ended)');
      });

      it('should not check a window whose place was unknown at the read', async () => {
        mockWindowFrame.mockRejectedValueOnce(new Error('the helper ended'));
        await reader.readUI();

        const located = await reader.locateRef('ref_1');

        expect(located.point).toEqual([730, 448]);
        expect(located.note).toBeUndefined();
        expect(mockWindowFrame).toHaveBeenCalledTimes(1);
      });

      it('should not check a window without an ID, one the helper could not pair', async () => {
        mockMacTree([{ ...board[0], windowId: undefined }]);
        await reader.readUI();

        expect((await reader.locateRef('ref_1')).point).toEqual([730, 448]);
        expect(mockWindowFrame).not.toHaveBeenCalled();
      });

      // Its refs are gone, and so must be the window: a stale frame would shift another window's refs
      it('should forget the window with the next read', async () => {
        mockWindowFrame.mockResolvedValue(AT_READ);
        await reader.readUI();
        mockMacTree([{ ...board[0], windowId: undefined }]);
        await reader.readUI();
        mockWindowFrame.mockClear();

        await reader.locateRef('ref_1');

        expect(mockWindowFrame).not.toHaveBeenCalled();
      });

      it('should refuse a ref it does not know', async () => {
        await reader.readUI();

        await expect(reader.locateRef('ref_9')).rejects.toThrow('Element "ref_9" not found. Run desktop_read_ui first.');
      });
    });

    describe('findElements', () => {
      it('should find elements by name', async () => {
        mockMacTree(sampleTreeMacOS);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'Save');
        expect(matches).toHaveLength(1);
        expect(matches[0].name).toBe('Save');
      });

      it('should find elements by role', async () => {
        mockMacTree(sampleTreeMacOS);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'button');
        expect(matches.length).toBeGreaterThanOrEqual(2);
      });

      it('should find elements by value', async () => {
        mockMacTree(sampleTreeMacOS);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'hello');
        expect(matches).toHaveLength(1);
        expect(matches[0].role).toBe('textfield');
      });

      it('should be case-insensitive', async () => {
        mockMacTree(sampleTreeMacOS);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'SAVE');
        expect(matches).toHaveLength(1);
      });

      it('should return empty array for no matches', async () => {
        mockMacTree(sampleTreeMacOS);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'nonexistent');
        expect(matches).toHaveLength(0);
      });
    });

    describe('formatTree', () => {
      it('should format tree as indented text', async () => {
        mockMacTree(sampleTreeMacOS);
        const elements = await reader.readUI();

        const output = reader.formatTree(elements);

        expect(output).toContain('window "My App"');
        expect(output).toContain('button "Save"');
        expect(output).toContain('(disabled)');
        expect(output).toContain('value="hello"');
      });
    });

    describe('choosing the window', () => {
      beforeEach(() => {
        mockMacTree([]);
        mockListWindows.mockResolvedValue(MAC_WINDOWS);
      });

      it('should read the focused window without a title, without listing windows', async () => {
        await reader.readUI();

        expect(uiArgs()).toEqual(['ui', '10']);
        expect(mockListWindows).not.toHaveBeenCalled();
      });

      it('should pass the depth on', async () => {
        await reader.readUI({ depth: 3 });

        expect(uiArgs()).toEqual(['ui', '3']);
      });

      it('should give the helper time and room for a large tree', async () => {
        await reader.readUI();

        expect(mockQuery.mock.calls[0]![1]).toEqual(
          expect.objectContaining({ timeoutMs: expect.any(Number), maxBuffer: 10 * 1024 * 1024 })
        );
      });

      it('should let the helper find an app by name first, in one query', async () => {
        // Apps are found without the window list: also with minimized or hidden windows, and without
        // Screen Recording (the list is consulted afterwards only for windows in front)
        await reader.readUI({ windowTitle: 'TextEdit' });

        expect(uiArgs()).toEqual(['ui', '10', 'app', 'TextEdit']);
        expect(mockQuery).toHaveBeenCalledTimes(1);
      });

      it('should pass on the helper\'s refusal of a name that several apps share', async () => {
        mockQuery.mockRejectedValue(helperError(1, 'App name "Cod" matches 2 apps: "Code", "Code - Insiders".'));

        await expect(reader.readUI({ windowTitle: 'Cod' })).rejects.toThrow('App name "Cod" matches 2 apps');
        expect(mockListWindows).not.toHaveBeenCalled();
      });

      it('should read a window by its title where no app has that name', async () => {
        mockQuery.mockRejectedValueOnce(helperError(4, 'no app named "Notizen"'));

        await reader.readUI({ windowTitle: 'Notizen' });

        expect(mockQuery.mock.calls.map(([args]) => args)).toEqual([
          ['ui', '10', 'app', 'Notizen'],
          ['ui', '10', '1050'],
        ]);
      });

      it('should refuse a title that matches differently titled windows', async () => {
        mockQuery.mockRejectedValueOnce(helperError(4, 'no app named ".rtf"'));

        await expect(reader.readUI({ windowTitle: '.rtf' })).rejects.toThrow('matches 2 windows');
        expect(mockQuery).toHaveBeenCalledTimes(1);
      });

      it('should say so when neither an app nor a window matches', async () => {
        mockQuery.mockRejectedValueOnce(helperError(4, 'no app named "Excel"'));

        await expect(reader.readUI({ windowTitle: 'Excel' })).rejects.toThrow('No app or window matching "Excel"');
        expect(mockQuery).toHaveBeenCalledTimes(1);
      });

      it('should point to Screen Recording when the window list is empty', async () => {
        mockQuery.mockRejectedValueOnce(helperError(4, 'no app named "Notizen"'));
        mockListWindows.mockResolvedValue([]);

        await expect(reader.readUI({ windowTitle: 'Notizen' })).rejects.toThrow('Screen Recording');
      });

      it('should note the choice among identically titled windows, and forget it on the next read', async () => {
        mockQuery.mockRejectedValueOnce(helperError(4, 'no app named "Unbenannt"'));
        mockListWindows.mockResolvedValue([macWin(2001, 'Unbenannt', 'TextEdit'), macWin(2002, 'Unbenannt', 'TextEdit')]);

        await reader.readUI({ windowTitle: 'Unbenannt' });

        expect(mockQuery.mock.calls[1]![0]).toEqual(['ui', '10', '2001']);
        expect(reader.lastNote).toContain('2 windows are titled exactly "Unbenannt"');

        await reader.readUI();
        expect(reader.lastNote).toBeUndefined();
      });

      describe('windows a click cannot reach', () => {
        const terminal = { ...macWin(1142, '~/Coding — claude', 'Terminal'), x: 0, y: 39, width: 888, height: 1067 };
        const settings = { ...macWin(1013, 'Festplattenvollzugriff', 'Systemeinstellungen'), x: 773, y: 435, width: 845, height: 625 };
        /** The tree the helper reads for an app name; its root says where the window lies */
        function appTree(placement: { onScreen?: boolean; windowId?: number }) {
          return [{ role: 'AXWindow', title: 'Festplattenvollzugriff', position: [773, 435], size: [845, 625], children: [], ...placement }];
        }
        const settingsTree = appTree({ onScreen: true, windowId: 1013 });

        it('should name the windows in front of an app\'s window, since a click on its refs reaches them', async () => {
          mockMacTree(settingsTree);
          mockListWindows.mockResolvedValue([terminal, settings]);

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(reader.lastNote).toContain('In front of this window');
          expect(reader.lastNote).toContain('"~/Coding — claude" (Terminal)');
          expect(reader.lastNote).toContain('Its elements are read in full');
        });

        it('should find the app\'s window in the list by its window ID, not by title and frame', async () => {
          // Another window with the same title and frame lies in front: only the ID tells them apart
          const pages = { ...settings, id: 77, processName: 'Pages' };
          mockMacTree(settingsTree);
          mockListWindows.mockResolvedValue([terminal, pages, settings]);

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(reader.lastNote).toContain('(Pages)');
        });

        it('should say when the helper finds the window off screen, and that a click lands on something else', async () => {
          mockMacTree(appTree({ onScreen: false }));
          mockListWindows.mockResolvedValue([terminal]);

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(reader.lastNote).toContain('"Festplattenvollzugriff" is not on screen');
          expect(reader.lastNote).toContain('whatever lies there now');
        });

        it('should say nothing about an on-screen window that is not in the list of normal windows', async () => {
          // A floating panel (a higher window level) lies above normal windows
          mockMacTree(appTree({ onScreen: true, windowId: 4242 }));
          mockListWindows.mockResolvedValue([terminal, settings]);

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(reader.lastNote).toBeUndefined();
        });

        it('should not claim anything without a window list, as without Screen Recording', async () => {
          mockMacTree(settingsTree);
          mockListWindows.mockResolvedValue([]);

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(reader.lastNote).toBeUndefined();
        });

        it('should not list windows where the helper could not place the window', async () => {
          mockMacTree(appTree({}));

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(mockListWindows).not.toHaveBeenCalled();
          expect(reader.lastNote).toBeUndefined();
        });

        it('should say nothing about a window in front', async () => {
          mockMacTree(settingsTree);
          mockListWindows.mockResolvedValue([settings, terminal]);

          await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(reader.lastNote).toBeUndefined();
        });

        it('should name the windows in front of a window chosen by title', async () => {
          mockQuery.mockRejectedValueOnce(helperError(4, 'no app named "Festplatten"')).mockResolvedValue('[]');
          mockListWindows.mockResolvedValue([terminal, settings]);

          await reader.readUI({ windowTitle: 'Festplatten' });

          expect(reader.lastNote).toContain('"~/Coding — claude" (Terminal)');
        });

        it('should still read the tree when the window list fails', async () => {
          mockMacTree(settingsTree);
          mockListWindows.mockRejectedValue(new Error('Screen Recording permission not granted'));

          const elements = await reader.readUI({ windowTitle: 'Systemeinstellungen' });

          expect(elements).toHaveLength(1);
          expect(reader.lastNote).toBeUndefined();
        });
      });

      it('should never run osascript', async () => {
        mockQuery.mockRejectedValueOnce(helperError(4, 'no app named "Notizen"'));
        await reader.readUI({ windowTitle: 'Notizen' });
        await reader.readUI();

        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });

    describe('error handling', () => {
      it('should throw with accessibility permissions hint', async () => {
        mockQuery.mockRejectedValue(
          Object.assign(new Error('Command failed: mac-helper ui 10'), { code: 3, stderr: 'accessibility permission not granted\n' })
        );

        await expect(reader.readUI()).rejects.toThrow('Accessibility permissions not granted');
      });

      it('should pass on the reason the helper gives', async () => {
        mockListWindows.mockResolvedValue(MAC_WINDOWS);
        mockQuery
          .mockRejectedValueOnce(helperError(4, 'no app named "Notizen"'))
          .mockRejectedValue(helperError(1, 'window 1050 of TextEdit is not in its accessibility tree'));

        await expect(reader.readUI({ windowTitle: 'Notizen' })).rejects.toThrow(
          'Failed to read accessibility tree: window 1050 of TextEdit is not in its accessibility tree'
        );
      });
    });
  });

  describe('Windows (UIA)', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'win32' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('locateRef', () => {
      // The helper gives the root the window's handle, the ID the window list has for it
      it('should follow a moved window by the handle the helper gives the root', async () => {
        mockUiaResponse([{ ...sampleTreeWindows[0], windowId: 2048 }]);
        mockWindowFrame.mockReset();
        mockWindowFrame
          .mockResolvedValueOnce({ x: 0, y: 0, width: 1920, height: 1080 })
          .mockResolvedValueOnce({ x: 100, y: 50, width: 1920, height: 1080 });
        await reader.readUI();
        const [x, y] = reader.getElementCenter('ref_1')!;

        const located = await reader.locateRef('ref_1');

        expect(located.point).toEqual([x + 100, y + 50]);
        expect(mockWindowFrame.mock.calls).toEqual([[2048], [2048]]);
      });
    });

    describe('readUI', () => {
      it('should parse UIA output into UIElement tree with refs', async () => {
        mockUiaResponse(sampleTreeWindows);

        const elements = await reader.readUI();

        expect(elements).toHaveLength(1);
        expect(elements[0].role).toBe('window');
        expect(elements[0].name).toBe('My App');
        expect(elements[0].children).toBeDefined();
      });

      it('should ask the Windows helper for the foreground window, with the depth', async () => {
        mockUiaResponse(sampleTreeWindows);

        await reader.readUI();

        expect(mockRequest).toHaveBeenCalledWith('uia', ['', '10'], 60000);
        // No PowerShell started per call any more
        expect(mockExecFile).not.toHaveBeenCalled();
      });

      it('should convert Windows UIA roles to friendly names', async () => {
        mockUiaResponse(sampleTreeWindows);

        const elements = await reader.readUI();

        expect(elements[0].role).toBe('window');
        expect(elements[0].children![0].role).toBe('toolbar');
        expect(elements[0].children![0].children![0].role).toBe('button');
        expect(elements[0].children![1].role).toBe('textfield'); // Edit -> textfield
      });

      it('should filter for interactive elements (Windows roles)', async () => {
        mockUiaResponse(sampleTreeWindows);

        const elements = await reader.readUI({ filter: 'interactive' });

        const allRoles: string[] = [];
        const collectRoles = (els: typeof elements) => {
          for (const el of els) {
            allRoles.push(el.role);
            if (el.children) collectRoles(el.children);
          }
        };
        collectRoles(elements);

        expect(allRoles).not.toContain('text');
        expect(allRoles).toContain('button');
        expect(allRoles).toContain('textfield');
      });

      it('should pass a whole depth, as the schema allows fractions', async () => {
        mockUiaResponse([]);

        await reader.readUI({ depth: 2.5 });

        expect(mockRequest).toHaveBeenCalledWith('uia', ['', '2'], 60000);
      });

      it('should pass the window title on as it is', async () => {
        mockUiaResponse([]);

        await reader.readUI({ windowTitle: 'Viktor’s "Notizen"', depth: 3 });

        expect(mockRequest).toHaveBeenCalledWith('uia', ['Viktor’s "Notizen"', '3'], 60000);
      });

      it('should handle empty tree', async () => {
        mockUiaResponse([]);

        const elements = await reader.readUI();
        expect(elements).toHaveLength(0);
      });

      it('should report a helper failure', async () => {
        mockRequest.mockRejectedValue(new Error('CoDriver: the Windows helper did not answer "uia".'));

        await expect(reader.readUI()).rejects.toThrow('Failed to read accessibility tree');
      });
    });

    describe('getElementByRef / getElementCenter (Windows)', () => {
      it('should cache Windows UIA elements by ref', async () => {
        mockUiaResponse(sampleTreeWindows);
        await reader.readUI();

        // ref_1 = Save button (first leaf in depth-first)
        const saveBtn = reader.getElementByRef('ref_1');
        expect(saveBtn).toBeDefined();
        expect(saveBtn!.role).toBe('button');
        expect(saveBtn!.name).toBe('Save');
      });

      it('should calculate element center for Windows UIA elements', async () => {
        mockUiaResponse(sampleTreeWindows);
        await reader.readUI();

        // ref_1 = Save button at position [100, 5] size [80, 28]
        const center = reader.getElementCenter('ref_1');
        expect(center).toBeDefined();
        expect(center![0]).toBe(140); // 100 + 80/2
        expect(center![1]).toBe(19);  // 5 + 28/2
      });
    });

    describe('findElements (Windows)', () => {
      it('should find elements by name in Windows UIA tree', async () => {
        mockUiaResponse(sampleTreeWindows);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'Save');
        expect(matches).toHaveLength(1);
        expect(matches[0].name).toBe('Save');
      });

      it('should find elements by friendly role', async () => {
        mockUiaResponse(sampleTreeWindows);
        const elements = await reader.readUI();

        const matches = reader.findElements(elements, 'button');
        expect(matches.length).toBeGreaterThanOrEqual(2);
      });
    });
  });

  describe('Linux (AT-SPI)', () => {
    /** python3 prints the tree, xdotool reports PID 4242 for the active window */
    function mockHelper(tree: unknown = sampleTreeLinux) {
      mockCommands(mockExecFile, {
        python3: JSON.stringify(tree),
        xdotool: '4242\n',
      });
    }

    beforeEach(() => {
      stubLinux();
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    describe('readUI', () => {
      it('should parse the helper output into a UIElement tree with refs', async () => {
        mockHelper();

        const elements = await reader.readUI({ windowTitle: 'My App' });

        expect(elements).toHaveLength(1);
        expect(elements[0].ref).toBe('ref_7');
        expect(elements[0].role).toBe('window');
        expect(elements[0].name).toBe('My App');
        expect(elements[0].bounds).toEqual([939, 402, 661, 465]);
      });

      it('should pass a whole depth, as the schema allows fractions and argparse wants an int', async () => {
        mockHelper();

        await reader.readUI({ windowTitle: 'My App', depth: 2.5 });

        expect(callsOf(mockExecFile, 'python3')[0]!.slice(1)).toEqual(['--depth=2', '--title=My App']);
      });

      it('should run the pyatspi helper script with python3', async () => {
        mockHelper();

        await reader.readUI({ windowTitle: 'My App', depth: 4 });

        const [args] = callsOf(mockExecFile, 'python3');
        expect(args![0]).toMatch(/scripts[\\/]atspi_tree\.py$/);
        expect(args!.slice(1)).toEqual(['--depth=4', '--title=My App']);
        expect(mockExecFile).toHaveBeenCalledWith(
          'python3',
          expect.any(Array),
          expect.objectContaining({ timeout: 60000, maxBuffer: 10 * 1024 * 1024 }),
          expect.any(Function)
        );
      });

      it('should pass a title as one argument, whatever it contains', async () => {
        mockHelper();

        await reader.readUI({ windowTitle: '--pid=1 "; rm -rf ~' });

        expect(callsOf(mockExecFile, 'python3')[0]!.at(-1)).toBe('--title=--pid=1 "; rm -rf ~');
      });

      it('should read the window that is active according to the window manager', async () => {
        mockHelper();

        await reader.readUI();

        expect(callsOf(mockExecFile, 'xdotool')).toEqual([['getactivewindow', 'getwindowpid']]);
        expect(callsOf(mockExecFile, 'python3')[0]!.slice(1)).toEqual(['--depth=10', '--pid=4242']);
      });

      it('should let the helper pick the active window when xdotool cannot', async () => {
        mockCommands(mockExecFile, { python3: '[]', xdotool: exitError(1) });

        await reader.readUI();

        expect(callsOf(mockExecFile, 'python3')[0]!.slice(1)).toEqual(['--depth=10']);
      });

      it('should convert AT-SPI roles to friendly names', async () => {
        mockHelper();

        const elements = await reader.readUI({ windowTitle: 'My App' });
        const roles = elements[0].children![0].children!.map((c) => c.role);

        expect(elements[0].children![0].role).toBe('group'); // filler
        expect(roles).toEqual(['button', 'checkbox', 'textfield', 'text', 'tab']);
      });

      it('should keep values, disabled state and descriptions', async () => {
        mockHelper();

        const elements = await reader.readUI({ windowTitle: 'My App' });
        const [save, wrap, search] = elements[0].children![0].children!;

        expect(save).toMatchObject({ name: 'Save', description: 'Save document', enabled: true });
        expect(wrap).toMatchObject({ name: 'Wrap lines', value: 'checked', enabled: false });
        expect(search).toMatchObject({ name: 'Search', value: 'hello' });
      });

      it('should filter for interactive elements (AT-SPI roles)', async () => {
        mockHelper();

        const elements = await reader.readUI({ windowTitle: 'My App', filter: 'interactive' });

        const allElements: string[] = [];
        const collect = (els: typeof elements) => {
          for (const el of els) {
            allElements.push(el.role);
            if (el.children) collect(el.children);
          }
        };
        collect(elements);

        expect(allElements).toEqual(['window', 'group', 'button', 'checkbox', 'textfield', 'tab']);
      });

      it('should handle an empty tree', async () => {
        mockHelper([]);

        await expect(reader.readUI({ windowTitle: 'Nope' })).resolves.toEqual([]);
      });
    });

    describe('getElementCenter / findElements', () => {
      it('should calculate the click target from desktop coordinates', async () => {
        mockHelper();
        await reader.readUI({ windowTitle: 'My App' });

        const [save] = reader.findElements(await reader.readUI({ windowTitle: 'My App' }), 'Save');

        expect(save!.role).toBe('button');
        // Save: position [950, 430], size [80, 28]
        expect(reader.getElementCenter(save!.ref)).toEqual([990, 444]);
      });

      it('should find elements by friendly role and value', async () => {
        mockHelper();
        const elements = await reader.readUI({ windowTitle: 'My App' });

        expect(reader.findElements(elements, 'checkbox').map((e) => e.name)).toEqual(['Wrap lines']);
        expect(reader.findElements(elements, 'hello').map((e) => e.name)).toEqual(['Search']);
      });
    });

    describe('error handling', () => {
      it('should pass on the install hint when pyatspi is missing', async () => {
        const hint = 'pyatspi is not available (No module named pyatspi). Install it with: sudo apt install python3-pyatspi';
        mockCommands(mockExecFile, { python3: exitError(3, `${hint}\n`), xdotool: '4242\n' });

        await expect(reader.readUI()).rejects.toThrow(`Failed to read accessibility tree: ${hint}`);
      });

      it('should report the last line of a Python traceback', async () => {
        const traceback = 'Traceback (most recent call last):\n  File "atspi_tree.py", line 1\nRuntimeError: bus gone\n';
        mockCommands(mockExecFile, { python3: exitError(1, traceback), xdotool: '4242\n' });

        await expect(reader.readUI()).rejects.toThrow('Failed to read accessibility tree: RuntimeError: bus gone');
      });

      it('should say how to install a missing python3', async () => {
        mockCommands(mockExecFile, { xdotool: '4242\n' });

        await expect(reader.readUI()).rejects.toThrow('python3 is not installed');
      });

      it('should reject Wayland sessions, where element positions are not global', async () => {
        stubLinux('wayland');
        mockHelper();

        await expect(reader.readUI()).rejects.toThrow('does not support Wayland');
        expect(mockExecFile).not.toHaveBeenCalled();
      });
    });
  });

  describe('unsupported platform', () => {
    beforeEach(() => {
      vi.stubGlobal('process', { ...process, platform: 'freebsd' });
    });

    afterEach(() => {
      vi.unstubAllGlobals();
    });

    it('should throw for readUI on unsupported platform', async () => {
      await expect(reader.readUI()).rejects.toThrow('not implemented');
    });
  });
});
