# Windows: draws a bluish glow along the edges of every monitor while CoDriver is working.
#
# Controlled by the MCP server over stdin, one command per line: "show" or "hide".
# Exits when stdin is closed, so the border can never outlive the server.
#
# Four strips per monitor, each a layered window with per-pixel alpha:
# - WS_EX_TRANSPARENT lets every click pass through to whatever is underneath;
# - WS_EX_NOACTIVATE and SWP_NOACTIVATE: the border never takes the focus and never becomes
#   the foreground window (desktop_windows marks that one);
# - the strips have no title, so desktop_windows leaves them out; WS_EX_TOOLWINDOW keeps them
#   off the taskbar and out of Alt+Tab;
# - WDA_EXCLUDEFROMCAPTURE asks screen capture to leave them out of screenshots.
#
# The server hands this file to powershell -Command rather than -File, so an execution policy
# set by group policy cannot block it. For experiments it also runs as a file:
#   powershell -NoProfile -ExecutionPolicy Bypass -File scripts\activity_overlay.ps1
# C# 5 only: Windows PowerShell 5.1 compiles Add-Type code with the .NET Framework compiler.

$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class CoDriverOverlay {
    // Same blue as on macOS and Linux
    const double Red = 0.16 * 255, Green = 0.47 * 255, Blue = 1.0 * 255;
    const int GlowWidth = 14; // pixels at 100 % scaling; fades from the screen edge inwards
    const double GlowAlpha = 0.8;
    const uint RaiseIntervalMs = 1000;
    const string WindowClass = "CoDriverActivityBorder";

    const uint WM_DESTROY = 0x0002, WM_DISPLAYCHANGE = 0x007E, WM_TIMER = 0x0113;
    // WM_APP + n, posted by the thread that reads stdin
    const uint CMD_SHOW = 0x8001, CMD_HIDE = 0x8002, CMD_QUIT = 0x8003;

    const uint WS_POPUP = 0x80000000;
    const uint WS_EX_TOPMOST = 0x00000008, WS_EX_TRANSPARENT = 0x00000020, WS_EX_TOOLWINDOW = 0x00000080,
               WS_EX_LAYERED = 0x00080000, WS_EX_NOACTIVATE = 0x08000000;
    const uint SWP_NOSIZE = 0x0001, SWP_NOMOVE = 0x0002, SWP_NOACTIVATE = 0x0010, SWP_SHOWWINDOW = 0x0040;
    static readonly IntPtr HWND_TOPMOST = new IntPtr(-1);
    static readonly IntPtr RAISE_TIMER = new IntPtr(1);
    const uint WDA_EXCLUDEFROMCAPTURE = 0x00000011;
    const uint ULW_ALPHA = 0x00000002;
    const byte AC_SRC_ALPHA = 0x01;

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct SIZE { public int Width, Height; }

    [StructLayout(LayoutKind.Sequential)]
    struct BLENDFUNCTION { public byte BlendOp, BlendFlags, SourceConstantAlpha, AlphaFormat; }

    [StructLayout(LayoutKind.Sequential)]
    struct MSG { public IntPtr Hwnd; public uint Message; public IntPtr WParam, LParam; public uint Time; public POINT Point; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct WNDCLASSEX {
        public int Size;
        public uint Style;
        public IntPtr WndProc;
        public int ClassExtra, WindowExtra;
        public IntPtr Instance, Icon, Cursor, Background;
        public string MenuName, ClassName;
        public IntPtr SmallIcon;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct BITMAPINFOHEADER {
        public int Size, Width, Height;
        public short Planes, BitCount;
        public int Compression, SizeImage, XPelsPerMeter, YPelsPerMeter, ColorsUsed, ColorsImportant;
    }

    delegate IntPtr WndProcDelegate(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, ref RECT bounds, IntPtr data);

    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern ushort RegisterClassEx(ref WNDCLASSEX wc);
    [DllImport("user32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
    static extern IntPtr CreateWindowEx(uint exStyle, string className, string windowName, uint style,
        int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr param);
    [DllImport("user32.dll")]
    static extern bool DestroyWindow(IntPtr hwnd);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr DefWindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetMessage(out MSG msg, IntPtr hwnd, uint filterMin, uint filterMax);
    [DllImport("user32.dll")]
    static extern bool TranslateMessage(ref MSG msg);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr DispatchMessage(ref MSG msg);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")]
    static extern void PostQuitMessage(int exitCode);
    [DllImport("user32.dll")]
    static extern bool SetWindowPos(IntPtr hwnd, IntPtr insertAfter, int x, int y, int width, int height, uint flags);
    [DllImport("user32.dll")]
    static extern IntPtr SetTimer(IntPtr hwnd, IntPtr id, uint elapse, IntPtr timerProc);
    [DllImport("user32.dll")]
    static extern bool KillTimer(IntPtr hwnd, IntPtr id);
    [DllImport("user32.dll")]
    static extern bool UpdateLayeredWindow(IntPtr hwnd, IntPtr dstDc, ref POINT dstPos, ref SIZE size,
        IntPtr srcDc, ref POINT srcPos, uint colorKey, ref BLENDFUNCTION blend, uint flags);
    [DllImport("user32.dll")]
    static extern IntPtr GetDC(IntPtr hwnd);
    [DllImport("user32.dll")]
    static extern int ReleaseDC(IntPtr hwnd, IntPtr hdc);
    [DllImport("user32.dll")]
    static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
    [DllImport("user32.dll")]
    static extern bool SetWindowDisplayAffinity(IntPtr hwnd, uint affinity);
    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [DllImport("shcore.dll")]
    static extern int GetDpiForMonitor(IntPtr monitor, int dpiType, out uint dpiX, out uint dpiY);
    [DllImport("gdi32.dll")]
    static extern IntPtr CreateCompatibleDC(IntPtr hdc);
    [DllImport("gdi32.dll")]
    static extern bool DeleteDC(IntPtr hdc);
    [DllImport("gdi32.dll")]
    static extern IntPtr CreateDIBSection(IntPtr hdc, ref BITMAPINFOHEADER header, uint usage,
        out IntPtr bits, IntPtr section, uint offset);
    [DllImport("gdi32.dll")]
    static extern IntPtr SelectObject(IntPtr hdc, IntPtr obj);
    [DllImport("gdi32.dll")]
    static extern bool DeleteObject(IntPtr obj);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    static extern IntPtr GetModuleHandle(string moduleName);

    /// Kept in a field, so the garbage collector does not free it while Windows calls it
    static WndProcDelegate windowProc;
    static IntPtr instance;
    /// Hidden, never shown: receives the commands and, as a top-level window, display changes
    static IntPtr control;
    static readonly List<IntPtr> strips = new List<IntPtr>();
    static bool visible;

    public static void Run() {
        BecomeDpiAware();
        instance = GetModuleHandle(null);
        windowProc = WindowProc;

        var wc = new WNDCLASSEX();
        wc.Size = Marshal.SizeOf(typeof(WNDCLASSEX));
        wc.WndProc = Marshal.GetFunctionPointerForDelegate(windowProc);
        wc.Instance = instance;
        wc.ClassName = WindowClass;
        if (RegisterClassEx(ref wc) == 0) throw new Win32Exception();

        control = CreateWindowEx(WS_EX_TOOLWINDOW, WindowClass, null, WS_POPUP, 0, 0, 0, 0,
            IntPtr.Zero, IntPtr.Zero, instance, IntPtr.Zero);
        if (control == IntPtr.Zero) throw new Win32Exception();

        var reader = new Thread(ReadCommands);
        reader.IsBackground = true;
        reader.Start();

        MSG msg;
        while (GetMessage(out msg, IntPtr.Zero, 0, 0) > 0) {
            TranslateMessage(ref msg);
            DispatchMessage(ref msg);
        }
    }

    /// Physical pixels on every monitor, like CoDriver's screenshots and input coordinates
    static void BecomeDpiAware() {
        try {
            // PER_MONITOR_AWARE_V2 (Windows 10 1703+), then PER_MONITOR_AWARE (Windows 10 1607+)
            if (SetThreadDpiAwarenessContext(new IntPtr(-4)) != IntPtr.Zero) return;
            if (SetThreadDpiAwarenessContext(new IntPtr(-3)) != IntPtr.Zero) return;
        } catch (EntryPointNotFoundException) { }
        SetProcessDPIAware();
    }

    /// Runs on its own thread; the windows belong to the main thread and are only touched there
    static void ReadCommands() {
        try {
            using (var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false))) {
                string line;
                while ((line = input.ReadLine()) != null) {
                    switch (line.Trim()) {
                        case "show": PostMessage(control, CMD_SHOW, IntPtr.Zero, IntPtr.Zero); break;
                        case "hide": PostMessage(control, CMD_HIDE, IntPtr.Zero, IntPtr.Zero); break;
                    }
                }
            }
        } catch (IOException) {
            // A broken pipe means the same as the end of file
        } finally {
            // The server is gone, and the border goes with it
            PostMessage(control, CMD_QUIT, IntPtr.Zero, IntPtr.Zero);
        }
    }

    static IntPtr WindowProc(IntPtr hwnd, uint msg, IntPtr wParam, IntPtr lParam) {
        if (hwnd == control) {
            switch (msg) {
                case CMD_SHOW: Show(); return IntPtr.Zero;
                case CMD_HIDE: Hide(); return IntPtr.Zero;
                case CMD_QUIT: Hide(); DestroyWindow(control); return IntPtr.Zero;
                case WM_DESTROY: PostQuitMessage(0); return IntPtr.Zero;
                case WM_TIMER: Raise(); return IntPtr.Zero;
                case WM_DISPLAYCHANGE:
                    // Monitors added, removed or rearranged
                    if (visible) { Hide(); Show(); }
                    break;
            }
        }
        return DefWindowProc(hwnd, msg, wParam, lParam);
    }

    static void Show() {
        if (visible) return;
        visible = true;
        // Built on every show, so monitors plugged in or rearranged meanwhile are covered
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr monitor, IntPtr hdc, ref RECT bounds, IntPtr data) => {
            AddStrips(bounds, GlowFor(monitor));
            return true;
        }, IntPtr.Zero);
        SetTimer(control, RAISE_TIMER, RaiseIntervalMs, IntPtr.Zero);
    }

    static void Hide() {
        visible = false;
        KillTimer(control, RAISE_TIMER);
        foreach (var strip in strips) DestroyWindow(strip);
        strips.Clear();
    }

    /// Windows that become topmost later, like the taskbar when clicked, end up above the border
    static void Raise() {
        foreach (var strip in strips) {
            SetWindowPos(strip, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
        }
    }

    /// Glow width on a monitor, scaled like everything else on it
    static int GlowFor(IntPtr monitor) {
        try {
            uint dpiX, dpiY;
            if (GetDpiForMonitor(monitor, 0, out dpiX, out dpiY) == 0 && dpiX > 0) {
                return Math.Max(1, (int)Math.Round(GlowWidth * dpiX / 96.0));
            }
        } catch (DllNotFoundException) {
        } catch (EntryPointNotFoundException) { }
        return GlowWidth;
    }

    static void AddStrips(RECT b, int glow) {
        int width = b.Right - b.Left, height = b.Bottom - b.Top;
        AddStrip(b.Left, b.Top, width, glow, 0, 1, glow);           // top
        AddStrip(b.Left, b.Bottom - glow, width, glow, 0, -1, glow); // bottom
        AddStrip(b.Left, b.Top, glow, height, 1, 0, glow);          // left
        AddStrip(b.Right - glow, b.Top, glow, height, -1, 0, glow);  // right
    }

    /// One strip along a screen edge; (dx, dy) points from the edge towards the middle
    static void AddStrip(int x, int y, int width, int height, int dx, int dy, int glow) {
        IntPtr strip = CreateWindowEx(
            WS_EX_LAYERED | WS_EX_TRANSPARENT | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST,
            WindowClass, null, WS_POPUP, x, y, width, height, IntPtr.Zero, IntPtr.Zero, instance, IntPtr.Zero);
        if (strip == IntPtr.Zero) return;
        strips.Add(strip);
        // Fails before Windows 10 2004; the border then shows up in screenshots
        SetWindowDisplayAffinity(strip, WDA_EXCLUDEFROMCAPTURE);
        Paint(strip, x, y, width, height, dx, dy, glow);
        // Shows it without activating it, above every window that is not topmost
        SetWindowPos(strip, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW);
    }

    /// Fills the strip with a gradient: GlowAlpha at the screen edge, clear after glow pixels
    static void Paint(IntPtr strip, int x, int y, int width, int height, int dx, int dy, int glow) {
        // Premultiplied BGRA, one value per distance from the edge
        var shades = new int[glow];
        for (int d = 0; d < glow; d++) {
            double a = GlowAlpha * (1.0 - (d + 0.5) / glow);
            shades[d] = ((int)Math.Round(255 * a) << 24) | ((int)Math.Round(Red * a) << 16)
                | ((int)Math.Round(Green * a) << 8) | (int)Math.Round(Blue * a);
        }
        var pixels = new int[width * height];
        for (int row = 0; row < height; row++) {
            for (int col = 0; col < width; col++) {
                int d = dx > 0 ? col : dx < 0 ? width - 1 - col : dy > 0 ? row : height - 1 - row;
                pixels[row * width + col] = shades[d];
            }
        }

        var header = new BITMAPINFOHEADER();
        header.Size = Marshal.SizeOf(typeof(BITMAPINFOHEADER));
        header.Width = width;
        header.Height = -height; // top-down rows
        header.Planes = 1;
        header.BitCount = 32;

        IntPtr screen = GetDC(IntPtr.Zero);
        IntPtr memory = CreateCompatibleDC(screen);
        IntPtr bits;
        IntPtr bitmap = CreateDIBSection(screen, ref header, 0, out bits, IntPtr.Zero, 0);
        if (bitmap != IntPtr.Zero) {
            IntPtr previous = SelectObject(memory, bitmap);
            Marshal.Copy(pixels, 0, bits, pixels.Length);
            var position = new POINT();
            position.X = x;
            position.Y = y;
            var size = new SIZE();
            size.Width = width;
            size.Height = height;
            var source = new POINT();
            var blend = new BLENDFUNCTION();
            blend.SourceConstantAlpha = 255;
            blend.AlphaFormat = AC_SRC_ALPHA;
            UpdateLayeredWindow(strip, screen, ref position, ref size, memory, ref source, 0, ref blend, ULW_ALPHA);
            SelectObject(memory, previous);
            DeleteObject(bitmap);
        }
        DeleteDC(memory);
        ReleaseDC(IntPtr.Zero, screen);
    }
}
'@

[CoDriverOverlay]::Run()
