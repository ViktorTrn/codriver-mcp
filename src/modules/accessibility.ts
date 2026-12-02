/**
 * Accessibility Module
 * macOS: Accessibility API (AXUIElement) in the compiled Swift helper (mac-helper.ts, `mac_helper ui`)
 * Windows: UI Automation (System.Windows.Automation) in the long-running C# helper (win-helper.ts)
 * Linux (X11): AT-SPI via a Python helper script using pyatspi (scripts/atspi_tree.py)
 * Provides UI element enumeration with ref IDs for programmatic interaction.
 */

import { fileURLToPath } from 'node:url';
import { winHelper } from './win-helper.js';
import { macHelper } from './mac-helper.js';
import { windowManager } from './window-manager.js';
import { coverNote, emptyListHint, pickWindow } from './window-match.js';
import { assertX11, runTool } from './linux.js';
import type { UIElement, ReadUIOptions, RawUIElement, Region, WindowInfo, WindowFrame, LocatedRef } from '../types/index.js';

/** Large trees take a while; the former per-call PowerShell had the same limit */
const UIA_TIMEOUT_MS = 60_000;

/** The Swift helper stops reading after 20 s and returns what it has; this leaves it room */
const MAC_UI_TIMEOUT_MS = 30_000;

/** A tree of 2000 elements with long texts stays well below this */
const MAC_UI_MAX_BUFFER = 10 * 1024 * 1024;

/** Exit code of `mac_helper ui` when the Accessibility permission is missing */
const MAC_HELPER_NOT_TRUSTED = 3;

/** Exit code of `mac_helper ui <depth> app <name>` when no running app has that name */
const MAC_HELPER_NO_APP = 4;

/** No app matched the name, so it is tried as a window title */
class NoMatchingApp extends Error {}

/** How a cover note puts it for a tree (see coverNote): the AX API reads covered elements too */
const READ_IN_FULL = 'Its elements are read in full';

/** AT-SPI helper script; two levels up from both src/modules and dist/modules */
const ATSPI_SCRIPT = fileURLToPath(new URL('../../scripts/atspi_tree.py', import.meta.url));


/** Interactive roles that are typically actionable (macOS AX + Windows UIA + Linux AT-SPI) */
const INTERACTIVE_ROLES = new Set([
  // macOS AX roles
  'AXButton', 'AXCheckBox', 'AXRadioButton', 'AXTextField', 'AXTextArea',
  'AXComboBox', 'AXPopUpButton', 'AXMenuButton', 'AXSlider', 'AXIncrementor',
  'AXLink', 'AXTab', 'AXTabGroup', 'AXMenuItem', 'AXMenu', 'AXToolbar',
  'AXList', 'AXTable', 'AXOutline', 'AXDisclosureTriangle', 'AXSwitch',
  'AXColorWell', 'AXDateField', 'AXSearchField', 'AXSecureTextField',
  // Windows UIA ControlType names
  'Button', 'CheckBox', 'RadioButton', 'Edit', 'ComboBox', 'Slider',
  'Hyperlink', 'Tab', 'TabItem', 'MenuItem', 'Menu', 'MenuBar',
  'ToolBar', 'List', 'ListItem', 'Table', 'Tree', 'TreeItem',
  'DataGrid', 'DataItem', 'ScrollBar', 'Spinner',
  // Linux AT-SPI role names ("entry" and "text area" are editable text, see atspi_tree.py)
  'push button', 'button', 'toggle button', 'check box', 'radio button', 'entry', 'text area',
  'password text', 'combo box', 'slider', 'spin button', 'scroll bar', 'link',
  'page tab', 'page tab list', 'menu', 'menu bar', 'menu item', 'check menu item',
  'radio menu item', 'tool bar', 'list', 'list item', 'table', 'table cell',
  'tree', 'tree table', 'tree item', 'terminal',
]);

export class AccessibilityReader {
  /** Cache of last-read elements by ref ID for click/type interactions */
  private _elementCache = new Map<string, UIElement>();
  private _refCounter = 0;
  /**
   * The window of the last read, where its ID in the window list is known, and where it lay
   * then. Shared like the ref cache.
   */
  private _window: { id: number; frame: WindowFrame } | undefined;

  /**
   * What the caller of the last named read should know about its window, or undefined; macOS only:
   * which of several identically titled windows it is (see pickWindow), which windows lie in front
   * of it, or that it is not on screen, since a click on a ref reaches whatever lies there.
   * Shared by all calls, like the ref cache: two reads at once overwrite each other's.
   */
  lastNote: string | undefined;

  /**
   * Read the accessibility tree of a window or the frontmost app.
   */
  async readUI(options: ReadUIOptions = {}): Promise<UIElement[]> {
    const { windowTitle, filter = 'all' } = options;
    // The tool schema allows a fractional depth; the readers take a whole number
    const depth = Math.trunc(options.depth ?? 10);
    this.lastNote = undefined;

    let rawTree: RawUIElement[];
    if (process.platform === 'darwin') {
      rawTree = await this.readTreeMac(windowTitle, depth);
    } else if (process.platform === 'win32') {
      rawTree = await this.readTreeUIA(windowTitle, depth);
    } else if (process.platform === 'linux') {
      rawTree = await this.readTreeAtspi(windowTitle, depth);
    } else {
      throw new Error(`Accessibility reading not implemented for ${process.platform}.`);
    }

    // Where the window lay at the read, so a ref click can follow it when it moves
    const window = await this.windowOf(rawTree);

    // Reset ref counter and cache for each read
    this._refCounter = 0;
    this._elementCache.clear();
    this._window = window;

    const elements = this.assignRefs(rawTree, filter);
    return elements;
  }

  /**
   * Look up a cached element by its ref ID.
   */
  getElementByRef(ref: string): UIElement | undefined {
    return this._elementCache.get(ref);
  }

  /**
   * Get the center coordinate of an element by ref, where the last read found it.
   */
  getElementCenter(ref: string): [number, number] | undefined {
    const el = this._elementCache.get(ref);
    if (!el) return undefined;
    const [x, y, w, h] = el.bounds;
    return [Math.round(x + w / 2), Math.round(y + h / 2)];
  }

  /**
   * Where a ref's element lies now: where the last read found it, moved along with its window if
   * the window moved since. Refuses a window that is no longer on screen or changed its size, since
   * a click there would reach something else. Where the window's ID is unknown (Linux, or a window
   * the macOS helper could not pair) the element is taken where it was read, as before.
   */
  async locateRef(ref: string): Promise<LocatedRef> {
    const element = this._elementCache.get(ref);
    const center = this.getElementCenter(ref);
    if (!element || !center) throw new Error(`Element "${ref}" not found. Run desktop_read_ui first.`);
    const window = this._window;
    if (!window) return { point: center, element };

    let now: WindowFrame | null;
    try {
      now = await windowManager.windowFrame(window.id);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      return {
        point: center,
        element,
        note: `Whether the window moved since desktop_read_ui could not be checked (${reason}); ` +
          `${ref} was taken where that read found it.`,
      };
    }
    if (!now) {
      throw new Error(
        `The window of ${ref} is no longer on screen (closed, minimized, hidden or on another Space), ` +
        'so a click at its place would reach something else. Bring it back and run desktop_read_ui again.'
      );
    }
    const then = window.frame;
    if (now.width !== then.width || now.height !== then.height) {
      throw new Error(
        `The window of ${ref} changed its size since desktop_read_ui (${then.width}x${then.height}, ` +
        `now ${now.width}x${now.height}), so its elements may lie elsewhere in it. Run desktop_read_ui again.`
      );
    }
    const dx = now.x - then.x;
    const dy = now.y - then.y;
    if (dx === 0 && dy === 0) return { point: center, element };
    return {
      point: [center[0] + dx, center[1] + dy],
      element,
      note: `The window moved by (${dx}, ${dy}) since desktop_read_ui; its refs were taken at their new place.`,
    };
  }

  /**
   * The window a tree was read from and where it lies, where the helper gave the root its ID. It only
   * adds information: without it ref clicks go where the read found their elements, as before.
   */
  private async windowOf(tree: RawUIElement[]): Promise<{ id: number; frame: WindowFrame } | undefined> {
    const id = tree[0]?.windowId;
    if (id === undefined) return undefined;
    try {
      const frame = await windowManager.windowFrame(id);
      return frame ? { id, frame } : undefined;
    } catch {
      return undefined;
    }
  }

  // --- macOS: Accessibility API in the Swift helper ---

  /**
   * Read one window's tree with `mac_helper ui`, which asks the Accessibility API for all
   * attributes of an element at once. Without a name it reads the focused window. A name is tried
   * as an app name first, in the helper, which finds running apps without the window list: also
   * with minimized or hidden windows and without the Screen Recording permission. Only if no app
   * matches is it a window title, resolved against the window list like a screenshot's.
   */
  private async readTreeMac(windowTitle: string | undefined, maxDepth: number): Promise<RawUIElement[]> {
    const depth = String(maxDepth);
    // The focused window lies in front, so clicks on its refs reach it
    if (!windowTitle?.trim()) return this.macTree(['ui', depth]);

    try {
      const tree = await this.macTree(['ui', depth, 'app', windowTitle]);
      this.lastNote = await this.reachNote(tree);
      return tree;
    } catch (error) {
      if (!(error instanceof NoMatchingApp)) throw error;
    }

    const windows = await windowManager.listWindows();
    const needle = windowTitle.toLowerCase();
    const titled = windows.filter((w) => w.title.toLowerCase().includes(needle));
    if (titled.length === 0) {
      throw new Error(`No app or window matching "${windowTitle}" found${emptyListHint(windows)}`);
    }
    const { window, note } = pickWindow(titled, windowTitle);
    this.lastNote = [note, coverNote(windows, window, READ_IN_FULL)].filter(Boolean).join('\n') || undefined;
    return this.macTree(['ui', depth, String(window.id)]);
  }

  /**
   * Whether clicks on the refs of an app's window (which the helper chose) reach it. The helper
   * says whether the window is on screen and, if so, gives its window ID: a note says when it is
   * not (its refs keep their old positions, where something else lies now), or names the windows
   * in front that overlap it. Only adds information, so it never fails the read.
   */
  private async reachNote(tree: RawUIElement[]): Promise<string | undefined> {
    const root = tree[0];
    if (root?.onScreen === false) {
      return (
        `The window "${root.title ?? ''}" is not on screen (minimized, hidden or on another Space): ` +
        'a click on its refs lands on whatever lies there now. Bring it on screen and to the front first.'
      );
    }
    if (root?.windowId === undefined) return undefined;
    let windows: WindowInfo[];
    try {
      windows = await windowManager.listWindows();
    } catch {
      return undefined;
    }
    // Missing from the list: a floating panel, which lies above normal windows, or no list at all
    // without the Screen Recording permission
    const listed = windows.find((w) => w.id === root.windowId);
    return listed ? coverNote(windows, listed, READ_IN_FULL) : undefined;
  }

  /** Run `mac_helper ui` with these arguments and parse the tree it prints */
  private async macTree(args: string[]): Promise<RawUIElement[]> {
    let stdout: string;
    try {
      stdout = await macHelper.query(args, { timeoutMs: MAC_UI_TIMEOUT_MS, maxBuffer: MAC_UI_MAX_BUFFER });
    } catch (error) {
      const err = error as { code?: unknown; stderr?: unknown } | null;
      if (err?.code === MAC_HELPER_NOT_TRUSTED) {
        throw new Error(
          'Accessibility permissions not granted. ' +
          'Go to System Settings > Privacy & Security > Accessibility and enable your terminal app.'
        );
      }
      if (err?.code === MAC_HELPER_NO_APP) throw new NoMatchingApp();
      // The helper explains what went wrong on stderr
      const reason = String(err?.stderr ?? '').trim() || (error instanceof Error ? error.message : String(error));
      throw new Error(`Failed to read accessibility tree: ${reason}`);
    }

    const trimmed = stdout.trim();
    if (!trimmed || trimmed === '[]') return [];
    return JSON.parse(trimmed) as RawUIElement[];
  }

  // --- Windows UIA Implementation ---

  private async readTreeUIA(windowTitle: string | undefined, maxDepth: number): Promise<RawUIElement[]> {
    try {
      // System.Windows.Automation in the Windows helper; the title goes in as an argument
      const json = await winHelper.request('uia', [windowTitle ?? '', String(maxDepth)], UIA_TIMEOUT_MS);
      return JSON.parse(json) as RawUIElement[];
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      throw new Error(`Failed to read accessibility tree: ${msg}`);
    }
  }

  // --- Linux AT-SPI Implementation ---

  private async readTreeAtspi(windowTitle: string | undefined, maxDepth: number): Promise<RawUIElement[]> {
    assertX11();
    const args = [ATSPI_SCRIPT, `--depth=${maxDepth}`];
    if (windowTitle) {
      args.push(`--title=${windowTitle}`);
    } else {
      // The window manager knows the frontmost window reliably; AT-SPI's own "active" state
      // is also set on helper windows and missing in some toolkits
      const pid = await this.activeWindowPidLinux();
      if (pid != null) args.push(`--pid=${pid}`);
    }

    try {
      const { stdout, stderr } = await runTool('python3', args, {
        maxBuffer: 10 * 1024 * 1024,
        timeout: 60000,
      });
      // The helper reports a truncated tree on stderr
      if (stderr.trim()) console.error(stderr.trim());

      const trimmed = stdout.trim();
      if (!trimmed || trimmed === '[]') return [];
      return JSON.parse(trimmed) as RawUIElement[];
    } catch (error) {
      // The helper explains missing prerequisites (pyatspi, accessibility bus) on stderr
      const stderr = String((error as { stderr?: unknown } | null)?.stderr ?? '').trim();
      const msg = stderr.split('\n').pop() || (error instanceof Error ? error.message : String(error));
      throw new Error(`Failed to read accessibility tree: ${msg}`);
    }
  }

  /** PID owning the active window, or null if it cannot be determined */
  private async activeWindowPidLinux(): Promise<number | null> {
    try {
      const { stdout } = await runTool('xdotool', ['getactivewindow', 'getwindowpid']);
      const pid = Number(stdout.trim());
      return Number.isInteger(pid) && pid > 0 ? pid : null;
    } catch {
      return null;
    }
  }

  /**
   * Recursively assign ref IDs to raw elements and build the cache.
   */
  private assignRefs(rawElements: RawUIElement[], filter: 'interactive' | 'all'): UIElement[] {
    const result: UIElement[] = [];

    for (const raw of rawElements) {
      const element = this.processElement(raw, filter);
      if (element) {
        result.push(element);
      }
    }

    return result;
  }

  private processElement(raw: RawUIElement, filter: 'interactive' | 'all'): UIElement | null {
    if (!raw) return null;

    const role = raw.role ?? 'AXUnknown';
    const isInteractive = INTERACTIVE_ROLES.has(role);

    // Process children first (depth-first)
    const children: UIElement[] = [];
    if (raw.children) {
      for (const child of raw.children) {
        const processed = this.processElement(child, filter);
        if (processed) {
          children.push(processed);
        }
      }
    }

    // If filtering for interactive only, skip non-interactive elements without interactive children
    if (filter === 'interactive' && !isInteractive && children.length === 0) {
      return null;
    }

    // Build bounds from position + size
    const bounds: Region = [
      raw.position?.[0] ?? 0,
      raw.position?.[1] ?? 0,
      raw.size?.[0] ?? 0,
      raw.size?.[1] ?? 0,
    ];

    this._refCounter++;
    const ref = `ref_${this._refCounter}`;

    const element: UIElement = {
      ref,
      role: this.friendlyRole(role),
      name: raw.title || raw.description || '',
      ...(raw.description && raw.title !== raw.description ? { description: raw.description } : {}),
      ...(raw.value != null ? { value: String(raw.value) } : {}),
      ...(raw.enabled != null ? { enabled: raw.enabled } : {}),
      bounds,
      ...(children.length > 0 ? { children } : {}),
    };

    // Cache for ref-based interactions
    this._elementCache.set(ref, element);

    return element;
  }

  /**
   * Convert role names to human-friendly names.
   * Supports macOS AX roles, Windows UIA ControlType names and Linux AT-SPI role names.
   */
  private friendlyRole(role: string): string {
    const map: Record<string, string> = {
      // macOS AX roles
      AXWindow: 'window',
      AXButton: 'button',
      AXCheckBox: 'checkbox',
      AXRadioButton: 'radio',
      AXTextField: 'textfield',
      AXTextArea: 'textarea',
      AXStaticText: 'text',
      AXImage: 'image',
      AXGroup: 'group',
      AXScrollArea: 'scroll-area',
      AXScrollBar: 'scrollbar',
      AXToolbar: 'toolbar',
      AXMenuBar: 'menubar',
      AXMenu: 'menu',
      AXMenuItem: 'menuitem',
      AXPopUpButton: 'popup',
      AXComboBox: 'combobox',
      AXList: 'list',
      AXTable: 'table',
      AXOutline: 'outline',
      AXRow: 'row',
      AXColumn: 'column',
      AXCell: 'cell',
      AXLink: 'link',
      AXTab: 'tab',
      AXTabGroup: 'tabgroup',
      AXSlider: 'slider',
      AXSplitGroup: 'splitgroup',
      AXSplitter: 'splitter',
      AXSheet: 'sheet',
      AXDrawer: 'drawer',
      AXHeading: 'heading',
      AXLayoutArea: 'layout',
      AXLayoutItem: 'layout-item',
      AXWebArea: 'webarea',
      AXUnknown: 'unknown',
      AXApplication: 'application',
      AXSwitch: 'switch',
      AXDisclosureTriangle: 'disclosure',
      AXProgressIndicator: 'progress',
      AXBusyIndicator: 'busy',
      AXSearchField: 'search',
      AXSecureTextField: 'password',
      AXDateField: 'datefield',
      AXColorWell: 'color',
      // Windows UIA ControlType names
      Window: 'window',
      Button: 'button',
      CheckBox: 'checkbox',
      RadioButton: 'radio',
      Edit: 'textfield',
      Document: 'textarea',
      Text: 'text',
      Image: 'image',
      Group: 'group',
      ScrollBar: 'scrollbar',
      ToolBar: 'toolbar',
      MenuBar: 'menubar',
      Menu: 'menu',
      MenuItem: 'menuitem',
      ComboBox: 'combobox',
      List: 'list',
      ListItem: 'listitem',
      Table: 'table',
      Tree: 'outline',
      TreeItem: 'treeitem',
      DataGrid: 'table',
      DataItem: 'row',
      Hyperlink: 'link',
      Tab: 'tabgroup',
      TabItem: 'tab',
      Slider: 'slider',
      Spinner: 'spinner',
      StatusBar: 'statusbar',
      Header: 'heading',
      HeaderItem: 'heading',
      Pane: 'group',
      TitleBar: 'titlebar',
      Thumb: 'thumb',
      ToolTip: 'tooltip',
      Calendar: 'datefield',
      Custom: 'custom',
      Unknown: 'unknown',
      // Linux AT-SPI role names (lowercase, so they never collide with the names above)
      frame: 'window',
      'file chooser': 'dialog',
      'push button': 'button',
      'toggle button': 'button',
      'check box': 'checkbox',
      'radio button': 'radio',
      entry: 'textfield',
      'text area': 'textarea',
      'password text': 'password',
      label: 'text',
      static: 'text',
      'combo box': 'combobox',
      'spin button': 'spinner',
      'scroll bar': 'scrollbar',
      'progress bar': 'progress',
      'page tab': 'tab',
      'page tab list': 'tabgroup',
      'menu bar': 'menubar',
      'popup menu': 'menu',
      'menu item': 'menuitem',
      'check menu item': 'menuitem',
      'radio menu item': 'menuitem',
      'tool bar': 'toolbar',
      'status bar': 'statusbar',
      'title bar': 'titlebar',
      'tool tip': 'tooltip',
      'list box': 'list',
      'list item': 'listitem',
      'table cell': 'cell',
      'table row': 'row',
      tree: 'outline',
      'tree table': 'outline',
      'tree item': 'treeitem',
      icon: 'image',
      panel: 'group',
      filler: 'group',
      section: 'group',
      grouping: 'group',
      'scroll pane': 'scroll-area',
      'split pane': 'splitgroup',
      'document web': 'webarea',
      'document frame': 'document',
      'document text': 'document',
    };
    return map[role] ?? role.replace(/^AX/, '').toLowerCase();
  }

  /**
   * Format the UI tree as human-readable text (like Chrome's read_page).
   */
  formatTree(elements: UIElement[], indent = 0): string {
    const lines: string[] = [];

    for (const el of elements) {
      const prefix = '  '.repeat(indent);
      const parts: string[] = [`[${el.ref}]`, el.role];

      if (el.name) parts.push(`"${el.name}"`);
      if (el.value) parts.push(`value="${el.value}"`);
      if (el.enabled === false) parts.push('(disabled)');

      lines.push(`${prefix}${parts.join(' ')}`);

      if (el.children) {
        lines.push(this.formatTree(el.children, indent + 1));
      }
    }

    return lines.join('\n');
  }

  /**
   * Find elements matching a search query (name, role, or value).
   */
  findElements(elements: UIElement[], query: string): UIElement[] {
    const matches: UIElement[] = [];
    const lowerQuery = query.toLowerCase();

    const search = (els: UIElement[]) => {
      for (const el of els) {
        const nameMatch = el.name.toLowerCase().includes(lowerQuery);
        const roleMatch = el.role.toLowerCase().includes(lowerQuery);
        const valueMatch = el.value?.toLowerCase().includes(lowerQuery) ?? false;
        const descMatch = el.description?.toLowerCase().includes(lowerQuery) ?? false;

        if (nameMatch || roleMatch || valueMatch || descMatch) {
          matches.push(el);
        }

        if (el.children) {
          search(el.children);
        }
      }
    };

    search(elements);
    return matches;
  }
}

export const accessibilityReader = new AccessibilityReader();
