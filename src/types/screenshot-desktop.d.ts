declare module 'screenshot-desktop' {
  interface ScreenshotOptions {
    format?: 'png' | 'jpg';
    filename?: string;
    /** Display ID from listDisplays(): a number on macOS, the output name (e.g. "eDP-1") on Linux */
    screen?: number | string;
  }

  interface Display {
    id: number | string;
    name: string;
    /** Linux only: geometry of the output on the X screen (from xrandr) */
    width?: number;
    height?: number;
    offsetX?: number;
    offsetY?: number;
    primary?: boolean;
  }

  function screenshot(options?: ScreenshotOptions): Promise<Buffer>;

  namespace screenshot {
    function listDisplays(): Promise<Display[]>;
    function all(): Promise<Buffer[]>;
  }

  export = screenshot;
}
