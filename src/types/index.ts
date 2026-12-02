/**
 * CoDriver MCP - Shared Type Definitions
 */

/** Coordinate on screen [x, y] */
export type Coordinate = [number, number];

/** Region on screen [x, y, width, height] */
export type Region = [number, number, number, number];

/** Mouse button types */
export type MouseButton = 'left' | 'right' | 'middle';

/** Scroll direction */
export type ScrollDirection = 'up' | 'down' | 'left' | 'right';

/** Window information */
export interface WindowInfo {
  id: number;
  title: string;
  processName: string;
  x: number;
  y: number;
  width: number;
  height: number;
  isFocused: boolean;
  /** False while minimized or on another workspace (Linux only) */
  isVisible?: boolean;
}

/** Where a window lies, in the units of the window list */
export type WindowFrame = Pick<WindowInfo, 'x' | 'y' | 'width' | 'height'>;

/** The window that currently receives keyboard input */
export interface ActiveWindow {
  /** Absent on macOS where the focused window could not be paired with an on-screen window */
  id?: number;
  /** May be empty: a dialog without a title can hold the keyboard focus */
  title: string;
  /** macOS: the app the window belongs to */
  processName?: string;
  /** Windows: title of the window this one belongs to (its root owner), a dialog's main window */
  owner?: string;
}

/** Screenshot options */
export interface ScreenshotOptions {
  windowTitle?: string;
  region?: Region;
  scale?: number;
  format?: 'png' | 'jpeg';
  quality?: number;
  screen?: number;
}

/** Screenshot result */
export interface ScreenshotResult {
  data: string; // base64
  mimeType: string;
  width: number;
  height: number;
  /** The window captured with windowTitle */
  window?: { title: string; processName: string };
  /**
   * Desktop rectangle the image shows, in the coordinates desktop_click expects, where it is known.
   * Image pixels and desktop units can differ: points on a Retina display, or after scaling.
   */
  area?: Region;
  /** Why this window was taken where its title alone did not single it out */
  note?: string;
}

/** Click options */
export interface ClickOptions {
  coordinate: Coordinate;
  button?: MouseButton;
  doubleClick?: boolean;
}

/** Type options */
export interface TypeOptions {
  text: string;
  slowly?: boolean;
}

/** Key press options */
export interface KeyOptions {
  key: string;
  repeat?: number;
}

/** Scroll options */
export interface ScrollOptions {
  coordinate: Coordinate;
  direction: ScrollDirection;
  amount?: number;
}

/** Drag options */
export interface DragOptions {
  startCoordinate: Coordinate;
  endCoordinate: Coordinate;
}

/** Display info for multi-monitor */
export interface DisplayInfo {
  id: number;
  name: string;
  /** Bounds in virtual desktop coordinates: pixels on Windows and Linux, points on macOS; may be negative */
  x?: number;
  y?: number;
  width?: number;
  height?: number;
}

/** OCR result */
export interface OcrResult {
  text: string;
  confidence: number;
}

/** UI Element from accessibility tree */
export interface UIElement {
  ref: string;
  role: string;
  name: string;
  description?: string;
  value?: string;
  enabled?: boolean;
  bounds: Region;
  children?: UIElement[];
}

/** Where a ref's element lies now, see AccessibilityReader.locateRef */
export interface LocatedRef {
  point: Coordinate;
  element: UIElement;
  /** Says that the window moved since the read, or that this could not be checked */
  note?: string;
}

/** Options for reading the accessibility tree */
export interface ReadUIOptions {
  windowTitle?: string;
  depth?: number;
  filter?: 'interactive' | 'all';
}

/** Click options with optional ref */
export interface ClickWithRefOptions extends ClickOptions {
  ref?: string;
}

/** Type options with optional ref */
export interface TypeWithRefOptions extends TypeOptions {
  ref?: string;
}

/** Raw UI element before ref assignment (from the AX API on macOS, UIA on Windows, AT-SPI on Linux) */
export interface RawUIElement {
  role: string | null;
  title: string | null;
  description: string | null;
  value: string | null;
  enabled: boolean | null;
  position: [number, number] | null;
  size: [number, number] | null;
  children: RawUIElement[];
  /** macOS, root of a window read by app name: whether it is on screen (the helper's placement) */
  onScreen?: boolean;
  /**
   * Root, where the helper can tell: the window's ID in the window list (macOS: CoreGraphics
   * window ID, Windows: window handle). A ref click looks the window up by it to follow a move.
   */
  windowId?: number;
}
