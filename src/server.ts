/**
 * CoDriver MCP Server
 * Registers all desktop automation tools with the MCP server
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';

import { screenCapture } from './modules/screen-capture.js';
import { inputController } from './modules/input-controller.js';
import { windowManager } from './modules/window-manager.js';
import { accessibilityReader } from './modules/accessibility.js';
import { appLauncher } from './modules/app-launcher.js';
import { ocrEngine } from './modules/ocr-engine.js';
import { MAX_IMAGE_EDGE, MAX_VISUAL_TOKENS, seenUnresized } from './modules/image-size.js';
import type { ActivityIndicator } from './modules/activity-indicator.js';
import type { ActiveWindow, Coordinate, LocatedRef, Region, ScreenshotResult } from './types/index.js';

/** How many screenshots the input tools can still take image pixels of */
const MAX_SHOTS = 20;

/** The image parameter of the input tools */
const imageParam = (what: string) =>
  z
    .string()
    .optional()
    .describe(
      `Image ID from desktop_screenshot (e.g. "shot_3"). If set, ${what} are pixels of that image as it was ` +
      'delivered, and CoDriver converts them into desktop coordinates. Works for window and screen screenshots, ' +
      'on every monitor and at any scale.'
    );

/**
 * Input schema of a tool that acts at a place: an unknown parameter is an error, not dropped.
 * screen, replaced by image, made x/y relative to a display; dropped silently, a caller that still
 * passes it would click at the bare x/y, on another monitor than it meant. The error says what to
 * do instead, or the caller's next try would be the same call without screen.
 */
const placedInput = <Shape extends z.ZodRawShape>(shape: Shape) =>
  z
    .object(shape, {
      errorMap: (issue, ctx) => ({
        message:
          issue.code === z.ZodIssueCode.unrecognized_keys
            ? `Unknown parameter(s): ${issue.keys.join(', ')}. Coordinates are on the desktop; for pixels of a ` +
              'screenshot pass its image ID as image (screen, which took pixels relative to a display, no longer exists).'
            : ctx.defaultError,
      }),
    })
    .strict();

export interface ServerOptions {
  /** Told about the start and end of every tool call, to show the user that CoDriver is working */
  indicator?: Pick<ActivityIndicator, 'begin' | 'end'>;
}

export function createServer({ indicator }: ServerOptions = {}): McpServer {
  const server = new McpServer(
    {
      name: 'codriver-mcp',
      version: '0.6.2',
    },
    {
      capabilities: {
        logging: {},
      },
    }
  );

  if (indicator) {
    // Wrap every tool registered below, whatever its signature
    const register = server.registerTool.bind(server) as (...args: unknown[]) => unknown;
    server.registerTool = ((name: string, config: unknown, handler: (...args: unknown[]) => unknown) =>
      register(name, config, async (...args: unknown[]) => {
        indicator.begin();
        try {
          return await handler(...args);
        } finally {
          indicator.end();
        }
      })) as typeof server.registerTool;
  }

  // Active window after the previous input action: undefined = not known, null = none active.
  // desktop_type compares against it to notice focus that moved without CoDriver's doing.
  let lastActiveWindow: ActiveWindow | null | undefined;

  // Screenshots whose desktop area is known, by image ID, so that the input tools can take pixels
  // of the image a model sees and CoDriver converts them, whatever their scale
  const shots = new Map<string, { area: Region; width: number; height: number }>();
  let shotCount = 0;

  /**
   * Keep a screenshot's geometry under a new image ID; none where its place is not known, or where
   * a model may see the image resized (an explicit scale), so pixels read off it would not match
   */
  function rememberShot({ area, width, height }: ScreenshotResult): string | undefined {
    if (!area || width <= 0 || height <= 0 || !seenUnresized(width, height)) return undefined;
    const id = `shot_${++shotCount}`;
    shots.set(id, { area, width, height });
    // A model clicks into an image it has just seen; the oldest IDs go
    if (shots.size > MAX_SHOTS) shots.delete(shots.keys().next().value!);
    return id;
  }

  /** Desktop coordinates of x/y given in desktop coordinates, or as pixels of a screenshot (image) */
  function toDesktop(image: string | undefined, x: number, y: number): Coordinate {
    if (image === undefined) return [x, y];
    const shot = shots.get(image);
    if (!shot) {
      throw new Error(
        `Image "${image}" is not known: only the last ${MAX_SHOTS} screenshots are kept. Take a new desktop_screenshot.`
      );
    }
    if (x < 0 || y < 0 || x >= shot.width || y >= shot.height) {
      throw new Error(`Pixel (${x}, ${y}) is outside image ${image} (${shot.width}x${shot.height}).`);
    }
    // The desktop unit under the centre of the pixel x/y lies in: rounding the pixel's corner, or a
    // fraction taken as it is, would put the last pixel one unit outside the area (Retina at scale 1)
    const [ax, ay, aw, ah] = shot.area;
    return [
      Math.floor(ax + ((Math.floor(x) + 0.5) * aw) / shot.width),
      Math.floor(ay + ((Math.floor(y) + 0.5) * ah) / shot.height),
    ];
  }

  /** Describe a point for tool output, with the conversion where image was used */
  function describeIn(image: string | undefined, x: number, y: number, [dx, dy]: Coordinate): string {
    return image === undefined ? `(${x}, ${y})` : `(${x}, ${y}) in image ${image} = desktop (${dx}, ${dy})`;
  }

  /** The error for image given with refs only, which are already in desktop coordinates, or undefined */
  function imageWithRefsOnly(image: string | undefined, refsOnly: boolean): string | undefined {
    return image !== undefined && refsOnly
      ? 'Error: image applies to x/y only; refs are already in desktop coordinates.'
      : undefined;
  }

  /**
   * Active window, or undefined if it cannot be determined, with the reason in why (returned, not
   * kept: tool calls can run in parallel); never fails the calling tool. required: wait for the
   * answer (expectWindow depends on it). Otherwise the lookup only adds information, so on Windows
   * and macOS it is skipped unless the helper can answer at once.
   */
  async function lookUpActiveWindow(
    required = false,
  ): Promise<{ window: ActiveWindow | null | undefined; why?: string }> {
    try {
      return { window: await windowManager.getActiveWindow({ ifIdle: !required }) };
    } catch (error) {
      return { window: undefined, why: error instanceof Error ? error.message : String(error) };
    }
  }

  /**
   * Remember where the focus is after an input action. Cheap on every platform: two xdotool calls
   * on Linux, one command of the long-running helper on Windows and macOS.
   */
  async function rememberActiveWindow(): Promise<void> {
    lastActiveWindow = (await lookUpActiveWindow()).window;
  }

  // === Phase 1: Core Tools ===

  server.registerTool(
    'desktop_screenshot',
    {
      title: 'Desktop Screenshot',
      description:
        'Take a screenshot of the entire desktop or a specific window. ' +
        'Returns the image as base64 PNG. Use windowTitle to capture a specific window. ' +
        'The result gives an image ID: pass it as image to desktop_click, desktop_scroll or desktop_drag ' +
        'with x/y as pixels of this image, and CoDriver converts them into desktop coordinates. ' +
        'A title that matches several windows is refused with their names. ' +
        'On macOS the image shows a window whole even where others cover it, but a click reaches the ' +
        'window on top; the result names such windows, so bring the window to the front before clicking.',
      inputSchema: {
        windowTitle: z
          .string()
          .optional()
          .describe(
            'Title of window to capture (substring match, ignoring case; a window with exactly this title wins). ' +
            'Omit for full desktop.'
          ),
        scale: z
          .number()
          .min(0.1)
          .max(1.0)
          .optional()
          .describe(
            'Scale factor 0.1-1.0 applied to the captured pixels. Default: one pixel per desktop unit ' +
            '(half the pixels of a Retina display), but no larger than models see without resizing (a 4K ' +
            'screen comes as 1456x819); pass 1.0 for every pixel. An image that models would see resized ' +
            'gets no image ID.'
          ),
        format: z
          .enum(['png', 'jpeg'])
          .optional()
          .describe('Image format. JPEG is smaller for remote usage. Default: png.'),
        quality: z
          .number()
          .min(1)
          .max(100)
          .optional()
          .describe('JPEG quality 1-100. Only used with format=jpeg. Default: 80.'),
        screen: z
          .number()
          .optional()
          .describe('Display/monitor ID to capture. Use desktop_displays to list available monitors.'),
      },
    },
    async ({ windowTitle, scale, format, quality, screen }) => {
      const result = await screenCapture.capture({
        windowTitle,
        // Left unset, the capture fits a window or screen to its desktop size
        scale,
        format: format ?? 'png',
        quality: quality ?? 80,
        screen,
      });
      return {
        content: [
          {
            type: 'image' as const,
            data: result.data,
            mimeType: result.mimeType,
          },
          {
            type: 'text' as const,
            text: describeScreenshot(result, rememberShot(result)),
          },
        ],
      };
    }
  );

  server.registerTool(
    'desktop_click',
    {
      title: 'Desktop Click',
      description:
        'Click at a specific coordinate or on a UI element by ref. ' +
        'Provide either (x, y) coordinates or a ref from desktop_read_ui/desktop_find. ' +
        'On macOS and Windows a ref follows its window if the window moved since the read; ' +
        'a window that is no longer on screen or changed its size is refused, so read it again.',
      inputSchema: placedInput({
        x: z.number().optional().describe('X on the desktop, or a pixel of the screenshot named by image. Required if no ref.'),
        y: z.number().optional().describe('Y on the desktop, or a pixel of the screenshot named by image. Required if no ref.'),
        ref: z
          .string()
          .optional()
          .describe('Element reference from desktop_read_ui (e.g. "ref_1"). Alternative to x/y.'),
        button: z
          .enum(['left', 'right', 'middle'])
          .optional()
          .describe('Mouse button. Default: left'),
        doubleClick: z
          .boolean()
          .optional()
          .describe('Double-click instead of single click'),
        image: imageParam('x/y'),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ x, y, ref, button, doubleClick, image }) => {
      let clickX: number;
      let clickY: number;
      let targetDesc: string;

      const conflict = imageWithRefsOnly(image, Boolean(ref));
      if (conflict) {
        return { content: [{ type: 'text' as const, text: conflict }], isError: true };
      }

      /** Says that the ref's window moved since the read, see locateRef */
      let refNote: string | undefined;
      if (ref) {
        let located: LocatedRef;
        try {
          located = await accessibilityReader.locateRef(ref);
        } catch (error) {
          return errorResult(error);
        }
        [clickX, clickY] = located.point;
        refNote = located.note;
        targetDesc = `${ref} (${located.element.role} "${located.element.name}") at (${clickX}, ${clickY})`;
      } else if (x != null && y != null) {
        try {
          [clickX, clickY] = toDesktop(image, x, y);
        } catch (error) {
          return errorResult(error);
        }
        targetDesc = describeIn(image, x, y, [clickX, clickY]);
      } else {
        return {
          content: [{ type: 'text' as const, text: 'Error: Provide either (x, y) coordinates or a ref.' }],
          isError: true,
        };
      }

      await inputController.click({
        coordinate: [clickX, clickY],
        button: button ?? 'left',
        doubleClick: doubleClick ?? false,
      });
      await rememberActiveWindow();

      return {
        content: [
          {
            type: 'text' as const,
            text: `Clicked ${button ?? 'left'} at ${targetDesc}${doubleClick ? ' (double)' : ''}` +
              (refNote ? `\n${refNote}` : ''),
          },
        ],
      };
    }
  );

  server.registerTool(
    'desktop_type',
    {
      title: 'Desktop Type',
      description:
        'Type text at the current cursor position or into a specific UI element. ' +
        'Provide ref to first click the element, then type. ' +
        'The result names the window that received the text and notes if the active window ' +
        'changed since the previous action or while typing. ' +
        'Provide expectWindow to refuse typing unless that window is active.',
      inputSchema: {
        text: z.string().describe('Text to type'),
        ref: z
          .string()
          .optional()
          .describe('Element reference to click first before typing (e.g. "ref_3"); follows a moved window like desktop_click.'),
        slowly: z
          .boolean()
          .optional()
          .describe('Type one character at a time (for apps with key handlers)'),
        expectWindow: z
          .string()
          .optional()
          .describe('Title the active window must contain (case-insensitive). Nothing is typed otherwise.'),
      },
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ text, ref, slowly, expectWindow }) => {
      // If ref provided, click the element first to focus it
      let refNote: string | undefined;
      if (ref) {
        let located: LocatedRef;
        try {
          located = await accessibilityReader.locateRef(ref);
        } catch (error) {
          return errorResult(error);
        }
        refNote = located.note;
        await inputController.click({ coordinate: located.point });
      }

      const { window: before, why } = await lookUpActiveWindow(expectWindow !== undefined);

      if (expectWindow !== undefined) {
        const title = before?.title;
        if (title === undefined || !title.toLowerCase().includes(expectWindow.toLowerCase())) {
          let actual =
            before === undefined ? `the active window could not be determined (${why})`
            : before === null ? 'no window is active'
            : `the active window is ${describeWindow(before)}`;
          // A dialog of the expected window stays refused: a "Save changes?" that came up unasked
          // would take typed letters as its shortcuts. Saying whose it is lets a model go on
          let hint = '';
          if (before?.owner) {
            actual += `, which belongs to "${before.owner}"`;
            if (before.owner.toLowerCase().includes(expectWindow.toLowerCase())) {
              hint = ' To type into it, pass part of its own title as expectWindow.';
            }
          }
          return {
            content: [{ type: 'text' as const, text: `Error: Nothing typed. Expected "${expectWindow}", but ${actual}.${hint}` }],
            isError: true,
          };
        }
      }

      const notes: string[] = refNote ? [refNote] : [];
      if (before !== undefined && lastActiveWindow !== undefined && !sameWindow(before, lastActiveWindow)) {
        notes.push(
          `Note: the active window changed since the previous action: ${describeWindow(lastActiveWindow)} -> ${describeWindow(before)}.`,
        );
      }

      await inputController.type({ text, slowly: slowly ?? false });

      const { window: after } = await lookUpActiveWindow();
      if (before !== undefined && after !== undefined && !sameWindow(before, after)) {
        notes.push(
          `Warning: the active window changed while typing: ${describeWindow(before)} -> ${describeWindow(after)}. ` +
            'Part of the text may have gone to the other window.',
        );
      }
      lastActiveWindow = after;

      const truncated = text.length > 50 ? text.slice(0, 50) + '...' : text;
      const typed = ref ? `Clicked ${ref} and typed: "${truncated}"` : `Typed: "${truncated}"`;
      const target = before ? ` into ${describeWindow(before)}` : '';
      return {
        content: [{ type: 'text' as const, text: [typed + target, ...notes].join('\n') }],
      };
    }
  );

  server.registerTool(
    'desktop_key',
    {
      title: 'Desktop Key',
      description:
        'Press a key or key combination. ' +
        'Examples: "enter", "ctrl+c", "ctrl+shift+s", "alt+tab", "f5". ' +
        'On Windows, ctrl+win+left/right (switch the virtual desktop) returns once the switch is complete, after up to 2 s per desktop, and says which desktop it is on.',
      inputSchema: {
        key: z
          .string()
          .describe(
            'Key or combination to press (e.g. "enter", "ctrl+c", "alt+tab", "f5", "super+v", "ctrl+plus"). Unknown key names are rejected.'
          ),
        repeat: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Number of times to press. Default: 1'),
      },
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ key, repeat }) => {
      const note = await inputController.key({ key, repeat: repeat ?? 1 });
      await rememberActiveWindow();
      return {
        content: [
          {
            type: 'text' as const,
            text: `Pressed: ${key}${(repeat ?? 1) > 1 ? ` x${repeat}` : ''}` + (note ? `\n${note}` : ''),
          },
        ],
      };
    }
  );

  server.registerTool(
    'desktop_scroll',
    {
      title: 'Desktop Scroll',
      description: 'Scroll at a specific position on the screen.',
      inputSchema: placedInput({
        x: z.number().describe('X on the desktop, or a pixel of the screenshot named by image'),
        y: z.number().describe('Y on the desktop, or a pixel of the screenshot named by image'),
        direction: z.enum(['up', 'down', 'left', 'right']).describe('Scroll direction'),
        amount: z
          .number()
          .min(1)
          .max(20)
          .optional()
          .describe('Number of scroll ticks. Default: 3'),
        image: imageParam('x/y'),
      }),
    },
    async ({ x, y, direction, amount, image }) => {
      let point: Coordinate;
      try {
        point = toDesktop(image, x, y);
      } catch (error) {
        return errorResult(error);
      }
      await inputController.scroll({
        coordinate: point,
        direction,
        amount: amount ?? 3,
      });
      await rememberActiveWindow();
      return {
        content: [
          {
            type: 'text' as const,
            text: `Scrolled ${direction} ${amount ?? 3}x at ${describeIn(image, x, y, point)}`,
          },
        ],
      };
    }
  );

  server.registerTool(
    'desktop_windows',
    {
      title: 'Desktop Windows',
      description:
        'List all open windows, or focus a specific window by title. ' +
        'Use action "list" to see windows, "focus" to bring a window to front.',
      inputSchema: {
        action: z
          .enum(['list', 'focus'])
          .describe('"list" to get all windows, "focus" to activate a window'),
        title: z
          .string()
          .optional()
          .describe('Window title to focus (substring match). Required for "focus" action.'),
      },
      annotations: {
        readOnlyHint: false,
      },
    },
    async ({ action, title }) => {
      if (action === 'list') {
        const windows = await windowManager.listWindows();
        const text = windows
          .map(
            (w) =>
              `[${w.isFocused ? '*' : ' '}] ${w.title} (${w.processName}) - ${w.width}x${w.height} at (${w.x},${w.y})` +
              (w.isVisible === false ? ' [hidden]' : '')
          )
          .join('\n');
        return {
          content: [
            {
              type: 'text' as const,
              text: windows.length > 0 ? `Open Windows:\n${text}` : 'No windows found.',
            },
          ],
        };
      }

      if (action === 'focus' && title) {
        await windowManager.focusWindow(title);
        await rememberActiveWindow();
        return {
          content: [
            {
              type: 'text' as const,
              text: `Focused window: "${title}"`,
            },
          ],
        };
      }

      return {
        content: [
          {
            type: 'text' as const,
            text: 'Error: "focus" action requires a "title" parameter',
          },
        ],
        isError: true,
      };
    }
  );

  // === Phase 2: Accessibility Tools ===

  server.registerTool(
    'desktop_read_ui',
    {
      title: 'Desktop Read UI',
      description:
        'Read the accessibility tree of the focused window or of one window chosen by windowTitle. ' +
        'Returns UI elements with ref IDs that can be used with desktop_click and desktop_type. ' +
        'Use filter "interactive" to show only buttons, text fields, etc.',
      inputSchema: {
        windowTitle: z
          .string()
          .optional()
          .describe(
            "Part of the window title (ignoring case). On macOS an app name works too and reads that app's " +
            'focused window, also a minimized or hidden one. Omit for the focused window.'
          ),
        depth: z
          .number()
          .min(1)
          .max(20)
          .optional()
          .describe('Maximum tree depth. Default: 10.'),
        filter: z
          .enum(['interactive', 'all'])
          .optional()
          .describe('"interactive" for buttons/inputs only, "all" for everything. Default: all.'),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ windowTitle, depth, filter }) => {
      const elements = await accessibilityReader.readUI({
        windowTitle,
        depth: depth ?? 10,
        filter: filter ?? 'all',
      });

      const tree = accessibilityReader.formatTree(elements);
      const count = countElements(elements);
      // Which window was read, and whether clicks on its refs reach it
      const note = accessibilityReader.lastNote ? `\n${accessibilityReader.lastNote}` : '';

      return {
        content: [
          {
            type: 'text' as const,
            text: (tree
              ? `UI Tree (${count} elements):\n${tree}`
              : 'No UI elements found. Is the app focused? Are accessibility permissions granted?') + note,
          },
        ],
      };
    }
  );

  server.registerTool(
    'desktop_find',
    {
      title: 'Desktop Find',
      description:
        'Find UI elements by name, role, or value. Returns matching elements with ref IDs. ' +
        'Searches the accessibility tree of the focused window, or of the window chosen by windowTitle. ' +
        'Use desktop_read_ui first to populate the tree, or this tool will read it automatically.',
      inputSchema: {
        query: z
          .string()
          .describe('Search query (matches element name, role, or value). E.g. "Save", "button", "search".'),
        windowTitle: z
          .string()
          .optional()
          .describe(
            "Part of the window title (ignoring case). On macOS an app name works too and searches that app's " +
            'focused window, also a minimized or hidden one. Omit for the focused window.'
          ),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ query, windowTitle }) => {
      // Always read fresh tree for find
      const elements = await accessibilityReader.readUI({
        windowTitle,
        depth: 10,
        filter: 'all',
      });

      const matches = accessibilityReader.findElements(elements, query);
      const note = accessibilityReader.lastNote ? `\n${accessibilityReader.lastNote}` : '';

      if (matches.length === 0) {
        return {
          content: [
            {
              type: 'text' as const,
              text: `No elements found matching "${query}".${note}`,
            },
          ],
        };
      }

      const lines = matches.map((el) => {
        const parts = [`[${el.ref}]`, el.role, `"${el.name}"`];
        if (el.value) parts.push(`value="${el.value}"`);
        if (el.enabled === false) parts.push('(disabled)');
        const [bx, by, bw, bh] = el.bounds;
        parts.push(`at (${bx},${by}) ${bw}x${bh}`);
        return parts.join(' ');
      });

      return {
        content: [
          {
            type: 'text' as const,
            text: `Found ${matches.length} element(s) matching "${query}":\n${lines.join('\n')}${note}`,
          },
        ],
      };
    }
  );

  // === Phase 4: Polish Tools ===

  server.registerTool(
    'desktop_drag',
    {
      title: 'Desktop Drag',
      description:
        'Drag from one position to another. Supports coordinate-based and ref-based start/end. ' +
        'Useful for drag & drop, resizing, and moving elements.',
      inputSchema: placedInput({
        startX: z.number().optional().describe('Start X on the desktop, or a pixel of the screenshot named by image. Required if no startRef.'),
        startY: z.number().optional().describe('Start Y on the desktop, or a pixel of the screenshot named by image. Required if no startRef.'),
        endX: z.number().optional().describe('End X on the desktop, or a pixel of the screenshot named by image. Required if no endRef.'),
        endY: z.number().optional().describe('End Y on the desktop, or a pixel of the screenshot named by image. Required if no endRef.'),
        startRef: z.string().optional().describe('Start element ref (alternative to startX/startY).'),
        endRef: z.string().optional().describe('End element ref (alternative to endX/endY).'),
        image: imageParam('startX/startY and endX/endY (not refs)'),
      }),
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ startX, startY, endX, endY, startRef, endRef, image }) => {
      let sx: number, sy: number, ex: number, ey: number;

      const conflict = imageWithRefsOnly(image, Boolean(startRef && endRef));
      if (conflict) {
        return { content: [{ type: 'text' as const, text: conflict }], isError: true };
      }

      // Both refs lie in the window of the last read, so a note on its move comes once
      const refNotes = new Set<string>();

      // Resolve start position
      if (startRef) {
        let located: LocatedRef;
        try {
          located = await accessibilityReader.locateRef(startRef);
        } catch (error) {
          return errorResult(error);
        }
        [sx, sy] = located.point;
        if (located.note) refNotes.add(located.note);
      } else if (startX != null && startY != null) {
        try {
          [sx, sy] = toDesktop(image, startX, startY);
        } catch (error) {
          return errorResult(error);
        }
      } else {
        return { content: [{ type: 'text' as const, text: 'Error: Provide start coordinates (startX/startY) or startRef.' }], isError: true };
      }

      // Resolve end position
      if (endRef) {
        let located: LocatedRef;
        try {
          located = await accessibilityReader.locateRef(endRef);
        } catch (error) {
          return errorResult(error);
        }
        [ex, ey] = located.point;
        if (located.note) refNotes.add(located.note);
      } else if (endX != null && endY != null) {
        try {
          [ex, ey] = toDesktop(image, endX, endY);
        } catch (error) {
          return errorResult(error);
        }
      } else {
        return { content: [{ type: 'text' as const, text: 'Error: Provide end coordinates (endX/endY) or endRef.' }], isError: true };
      }

      await inputController.drag({ startCoordinate: [sx, sy], endCoordinate: [ex, ey] });
      await rememberActiveWindow();

      return {
        content: [{
          type: 'text' as const,
          text: [`Dragged from (${sx},${sy}) to (${ex},${ey})`, ...refNotes].join('\n'),
        }],
      };
    }
  );

  server.registerTool(
    'desktop_launch',
    {
      title: 'Desktop Launch',
      description:
        'Launch or quit a desktop application by name. ' +
        'Use action "launch" to open an app, "quit" to close it, "is_running" to check status.',
      inputSchema: {
        action: z
          .enum(['launch', 'quit', 'is_running'])
          .describe('"launch" to open app, "quit" to close, "is_running" to check status'),
        appName: z
          .string()
          .describe(
            'Application name (e.g. "Safari", "Finder", "Visual Studio Code"). ' +
            'On Linux: name from the application menu, desktop file ID or executable (e.g. "Firefox", "xed"). ' +
            'On Windows: a program, the full path of a program or shortcut, or the exact name of a Start menu entry; ' +
            'a part of a name starts nothing and lists the entries containing it.'
          ),
      },
      annotations: {
        destructiveHint: true,
      },
    },
    async ({ action, appName }) => {
      if (action === 'launch') {
        const msg = await appLauncher.launch(appName);
        return { content: [{ type: 'text' as const, text: msg }] };
      }

      if (action === 'quit') {
        const msg = await appLauncher.quit(appName);
        return { content: [{ type: 'text' as const, text: msg }] };
      }

      // is_running
      const running = await appLauncher.isRunning(appName);
      return {
        content: [{ type: 'text' as const, text: `${appName}: ${running ? 'running' : 'not running'}` }],
      };
    }
  );

  server.registerTool(
    'desktop_ocr',
    {
      title: 'Desktop OCR',
      description:
        'Extract text from the screen using OCR (optical character recognition). ' +
        'Useful for apps without accessibility support. ' +
        'Optionally specify a region [x, y, width, height] to limit the scan area.',
      inputSchema: {
        x: z.number().optional().describe('Region X coordinate'),
        y: z.number().optional().describe('Region Y coordinate'),
        width: z.number().optional().describe('Region width'),
        height: z.number().optional().describe('Region height'),
        language: z.string().optional().describe('OCR language code (e.g. "eng", "deu"). Default: eng.'),
      },
      annotations: {
        readOnlyHint: true,
      },
    },
    async ({ x, y, width, height, language }) => {
      const region = (x != null && y != null && width != null && height != null)
        ? [x, y, width, height] as [number, number, number, number]
        : undefined;

      const result = await ocrEngine.recognize({ region, language: language ?? 'eng' });

      return {
        content: [{
          type: 'text' as const,
          text: result.text
            ? `OCR Text (${Math.round(result.confidence)}% confidence):\n${result.text}`
            : 'No text recognized in the specified area.',
        }],
      };
    }
  );

  server.registerTool(
    'desktop_displays',
    {
      title: 'Desktop Displays',
      description:
        'List all connected displays/monitors. ' +
        'Use the returned display ID with desktop_screenshot\'s screen parameter to capture a specific monitor.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
      },
    },
    async () => {
      const displays = await screenCapture.listDisplays();
      if (displays.length === 0) {
        return { content: [{ type: 'text' as const, text: 'No displays detected.' }] };
      }
      const lines = displays.map((d) =>
        d.width != null
          ? `[${d.id}] ${d.name} ${d.width}x${d.height} at (${d.x}, ${d.y})`
          : `[${d.id}] ${d.name}`
      );
      return {
        content: [{ type: 'text' as const, text: `Displays:\n${lines.join('\n')}` }],
      };
    }
  );

  return server;
}

/**
 * Text accompanying a screenshot: its size and, for a window, which one it is and how its pixels
 * convert into desktop_click coordinates (on Retina two pixels make one point, and scale shrinks them)
 */
function describeScreenshot({ width, height, window, area, note }: ScreenshotResult, imageId?: string): string {
  let text = `Screenshot: ${width}x${height}px`;
  if (window) text += ` of window "${window.title}" (${window.processName})`;
  if (area && width > 0 && height > 0) {
    const [x, y, w, h] = area.map((n) => Math.round(n * 100) / 100) as Region;
    const term = (origin: number, factor: number, pixel: string) => {
      const f = Math.round(factor * 10000) / 10000;
      return f === 1 ? `${origin} + ${pixel}` : `${origin} + ${pixel} * ${f}`;
    };
    text += `\nIt shows the desktop area at (${x}, ${y}), ${w}x${h}.`;
    if (imageId) {
      text +=
        ` To click into it, pass image: "${imageId}" with x/y as pixels of this image ` +
        'to desktop_click, desktop_scroll or desktop_drag; CoDriver converts them.';
    } else if (!seenUnresized(width, height)) {
      text +=
        ` No image ID: models before Claude Opus 4.7 see an image of ${width}x${height} resized (above ` +
        `${MAX_IMAGE_EDGE} pixels per edge or ${MAX_VISUAL_TOKENS} visual tokens of 28x28 pixels), and pixels ` +
        'read off it would miss. For an image to click into, leave scale unset.';
    }
    text += ` In desktop coordinates, image pixel (px, py) is at (${term(x, w / width, 'px')}, ${term(y, h / height, 'py')}).`;
  }
  if (note) text += `\n${note}`;
  return text;
}

/**
 * Whether two lookups found the same active window: by window ID where both have one (a title can
 * change while the window stays, Terminal's every second); where neither has one (macOS could not
 * pair it with an on-screen window), by title and app; where only one has one, by app alone, since
 * a title that differs may just have changed
 */
function sameWindow(a: ActiveWindow | null, b: ActiveWindow | null): boolean {
  if (a === null || b === null) return a === b;
  if (a.id !== undefined && b.id !== undefined) return a.id === b.id;
  if (a.id !== undefined || b.id !== undefined) return a.processName === b.processName;
  return a.title === b.title && a.processName === b.processName;
}

/** A window for tool output; with its app where known, which names a window without a title */
function describeWindow(win: ActiveWindow | null): string {
  if (!win) return 'no window';
  return win.processName ? `"${win.title}" (${win.processName})` : `"${win.title}"`;
}

/** Turn a thrown error into an MCP error result */
function errorResult(error: unknown) {
  const msg = error instanceof Error ? error.message : String(error);
  return { content: [{ type: 'text' as const, text: `Error: ${msg}` }], isError: true };
}

/** Count total elements in a tree */
function countElements(elements: { children?: { children?: unknown[] }[] }[]): number {
  let count = 0;
  for (const el of elements) {
    count++;
    if (el.children) {
      count += countElements(el.children as typeof elements);
    }
  }
  return count;
}
