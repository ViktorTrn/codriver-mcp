// Windows: CoDriver's long-running helper for windows, monitors, screenshots, UI Automation, the
// cursor, typed text and the environment of launched programs.
//
// Started once per server by win-helper.ts in a hidden Windows PowerShell, which compiles this
// file with Add-Type (C# 5, .NET Framework). Before it, every call started a new PowerShell and
// compiled its C# again: 0.3 to 0.9 s per call (measured on Windows 11).
//
// Protocol: "ready" once compiled, then one command per line on stdin, its arguments base64
// encoded UTF-8 and separated by spaces, and one answer per line on stdout: "ok <payload>" or
// "error <reason>". Ends at the end of stdin, so it never outlives the server.
//
// Each command runs with the DPI awareness its former PowerShell script had: window list, active
// window, focus and UI Automation unaware (the default of a fresh powershell.exe), monitors and
// capture per-monitor aware, so bounds are physical pixels like the input coordinates. move, new
// with the helper, is per-monitor aware too: it takes the coordinates of the screenshots.

using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Imaging;
using System.Globalization;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using Microsoft.Win32;

public static class CoDriverWinHelper {
    [DllImport("user32.dll")]
    static extern IntPtr SetThreadDpiAwarenessContext(IntPtr context);
    [DllImport("user32.dll")]
    static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")]
    static extern bool EnumWindows(EnumWindowsProc proc, IntPtr lParam);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")]
    static extern bool GetWindowRect(IntPtr hWnd, out RECT rect);
    [DllImport("user32.dll")]
    static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint processId);
    [DllImport("user32.dll")]
    static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool SetForegroundWindow(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool ShowWindow(IntPtr hWnd, int cmdShow);
    [DllImport("user32.dll")]
    static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool IsWindow(IntPtr hWnd);
    [DllImport("dwmapi.dll")]
    static extern int DwmGetWindowAttribute(IntPtr hWnd, int attribute, out int value, int size);
    [DllImport("user32.dll")]
    static extern IntPtr GetWindow(IntPtr hWnd, uint command);
    [DllImport("user32.dll")]
    static extern bool BringWindowToTop(IntPtr hWnd);
    [DllImport("user32.dll")]
    static extern bool AttachThreadInput(uint attach, uint attachTo, bool doAttach);
    [DllImport("kernel32.dll")]
    static extern uint GetCurrentThreadId();
    [DllImport("user32.dll")]
    static extern bool EnumDisplayMonitors(IntPtr hdc, IntPtr clip, MonitorEnumProc proc, IntPtr data);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)]
    static extern bool GetMonitorInfo(IntPtr monitor, ref MONITORINFOEX info);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll", SetLastError = true)]
    static extern bool GetCursorPos(out POINT point);
    [DllImport("user32.dll", SetLastError = true)]
    static extern uint SendInput(uint count, INPUT[] inputs, int size);
    [DllImport("kernel32.dll")]
    static extern IntPtr GetCurrentProcess();
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool CloseHandle(IntPtr handle);
    [DllImport("advapi32.dll", SetLastError = true)]
    static extern bool OpenProcessToken(IntPtr process, uint access, out IntPtr token);
    [DllImport("userenv.dll", SetLastError = true)]
    static extern bool CreateEnvironmentBlock(out IntPtr environment, IntPtr token, bool inherit);
    [DllImport("userenv.dll", SetLastError = true)]
    static extern bool DestroyEnvironmentBlock(IntPtr environment);

    delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);
    delegate bool MonitorEnumProc(IntPtr monitor, IntPtr hdc, ref RECT bounds, IntPtr data);

    [StructLayout(LayoutKind.Sequential)]
    struct RECT { public int Left, Top, Right, Bottom; }

    [StructLayout(LayoutKind.Sequential)]
    struct POINT { public int X, Y; }

    [StructLayout(LayoutKind.Sequential)]
    struct KEYBDINPUT { public ushort Vk; public ushort Scan; public uint Flags; public uint Time; public IntPtr ExtraInfo; }

    // Not sent; the union's largest member, which gives INPUT the size SendInput checks
    [StructLayout(LayoutKind.Sequential)]
    struct MOUSEINPUT { public int Dx, Dy; public uint MouseData, Flags, Time; public IntPtr ExtraInfo; }

    [StructLayout(LayoutKind.Explicit)]
    struct INPUTUNION { [FieldOffset(0)] public MOUSEINPUT Mouse; [FieldOffset(0)] public KEYBDINPUT Keyboard; }

    [StructLayout(LayoutKind.Sequential)]
    struct INPUT { public uint Type; public INPUTUNION Data; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct MONITORINFOEX {
        public int Size;
        public RECT Monitor;
        public RECT Work;
        public uint Flags;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)]
        public string DeviceName;
    }

    const uint MONITORINFOF_PRIMARY = 1;
    const uint GW_OWNER = 4;
    const int SW_RESTORE = 9;
    const uint INPUT_KEYBOARD = 1;
    const uint KEYEVENTF_KEYUP = 2;
    const uint KEYEVENTF_UNICODE = 4;
    const uint TOKEN_DUPLICATE = 0x0002;
    const uint TOKEN_QUERY = 0x0008;
    static readonly IntPtr DPI_UNAWARE = new IntPtr(-1);
    static readonly IntPtr DPI_PER_MONITOR_AWARE = new IntPtr(-3);
    static readonly IntPtr DPI_PER_MONITOR_AWARE_V2 = new IntPtr(-4);

    public static void Run() {
        var input = new StreamReader(Console.OpenStandardInput(), new UTF8Encoding(false));
        var output = new StreamWriter(Console.OpenStandardOutput(), new UTF8Encoding(false));
        output.NewLine = "\n";
        output.AutoFlush = true;
        output.WriteLine("ready");

        string line;
        while ((line = input.ReadLine()) != null) {
            if (line.Length == 0) continue;
            string answer;
            try {
                answer = "ok " + Execute(line.Split(' '));
            } catch (Exception e) {
                answer = "error " + OneLine(e is ProtocolException ? e.Message : e.GetType().Name + ": " + e.Message);
            }
            output.WriteLine(answer);
        }
    }

    static string Execute(string[] parts) {
        switch (parts[0]) {
            case "windows":
                Unaware();
                return ListWindows();
            case "active":
                Unaware();
                return ActiveWindow();
            case "focus":
                Unaware();
                return Focus(Arg(parts, 1));
            case "monitors":
                PerMonitorAware();
                return ListMonitors();
            case "capture":
                PerMonitorAware();
                return Capture(Arg(parts, 1), Arg(parts, 2)) ? "captured" : "not found";
            case "frame":
                Unaware();
                return Frame(int.Parse(Arg(parts, 1), CultureInfo.InvariantCulture));
            case "beforeswitch":
                return BeforeSwitch();
            case "awaitdesktop":
                return AwaitDesktop(int.Parse(Arg(parts, 1), CultureInfo.InvariantCulture), Arg(parts, 2));
            case "awaitcloak":
                return AwaitCloak(int.Parse(Arg(parts, 1), CultureInfo.InvariantCulture), Arg(parts, 2));
            case "uia":
                Unaware();
                return ReadTree(Arg(parts, 1), int.Parse(Arg(parts, 2), CultureInfo.InvariantCulture));
            case "move":
                PerMonitorAware();
                return Move(int.Parse(Arg(parts, 1), CultureInfo.InvariantCulture),
                    int.Parse(Arg(parts, 2), CultureInfo.InvariantCulture));
            case "type":
                return TypeText(Arg(parts, 1), int.Parse(Arg(parts, 2), CultureInfo.InvariantCulture));
            case "environment":
                return UserEnvironment();
            default:
                throw new ProtocolException("unknown command " + parts[0]);
        }
    }

    /// A malformed command; reported by its message alone, other errors also by their type
    class ProtocolException : Exception {
        public ProtocolException(string message) : base(message) { }
    }

    static string Arg(string[] parts, int index) {
        if (index >= parts.Length) throw new ProtocolException(parts[0] + " needs " + index + " argument(s)");
        return Encoding.UTF8.GetString(Convert.FromBase64String(parts[index]));
    }

    // --- DPI awareness, per command ---

    static void Unaware() {
        try {
            SetThreadDpiAwarenessContext(DPI_UNAWARE);
        } catch (EntryPointNotFoundException) {
            // Before Windows 10 1607 there is no per-thread awareness
        }
    }

    static void PerMonitorAware() {
        try {
            if (SetThreadDpiAwarenessContext(DPI_PER_MONITOR_AWARE_V2) != IntPtr.Zero) return;
            if (SetThreadDpiAwarenessContext(DPI_PER_MONITOR_AWARE) != IntPtr.Zero) return;
        } catch (EntryPointNotFoundException) { }
        SetProcessDPIAware();
    }

    // --- Cursor ---

    /// Put the cursor on a desktop pixel. robotjs moves it with SendInput's coordinates normalized
    /// to 0..65535 over the virtual desktop, which Windows maps back one pixel short on this
    /// desktop: robotjs's moveMouse(0, 0) put the cursor at (-1, 0) (measured on Windows 11).
    static string Move(int x, int y) {
        if (!SetCursorPos(x, y)) {
            // No access to the input desktop, for one (locked screen, an elevated prompt)
            throw new InvalidOperationException("SetCursorPos failed with Windows error " + Marshal.GetLastWin32Error());
        }
        POINT at;
        if (GetCursorPos(out at) && (at.X != x || at.Y != y)) {
            // A program can confine the cursor (ClipCursor)
            throw new InvalidOperationException("the cursor went to (" + at.X + ", " + at.Y + ") instead");
        }
        return "moved";
    }

    // --- Keyboard ---

    /// Type text as Unicode key events, each character pressed and released, pausing delayMs
    /// between characters. robotjs's typeString presses without releasing, so Windows marked every
    /// character after the first as an auto-repeat (bit 30 of lParam, measured on Windows 11), and
    /// a program that ignores repeated keys dropped the second of two equal letters: AutoCAD MEP
    /// took "AppData" as "ApData".
    static string TypeText(string text, int delayMs) {
        int size = Marshal.SizeOf(typeof(INPUT));
        int done = 0;
        while (done < text.Length) {
            // A surrogate pair goes in one call, so a pause never splits a character
            int units = char.IsSurrogatePair(text, done) ? 2 : 1;
            var inputs = new INPUT[2 * units];
            for (int i = 0; i < units; i++) {
                inputs[2 * i] = UnicodeKey(text[done + i], false);
                inputs[2 * i + 1] = UnicodeKey(text[done + i], true);
            }
            if (SendInput((uint)inputs.Length, inputs, size) != inputs.Length) {
                // The input desktop is not ours, for one (a locked screen)
                throw new InvalidOperationException("typed " + Characters(text, done) + " of " + Characters(text, text.Length)
                    + " characters, then SendInput failed with Windows error " + Marshal.GetLastWin32Error());
            }
            done += units;
            if (delayMs > 0 && done < text.Length) Thread.Sleep(delayMs);
        }
        return "typed";
    }

    static INPUT UnicodeKey(char unit, bool up) {
        var input = new INPUT();
        input.Type = INPUT_KEYBOARD;
        input.Data.Keyboard.Scan = unit;
        input.Data.Keyboard.Flags = up ? KEYEVENTF_UNICODE | KEYEVENTF_KEYUP : KEYEVENTF_UNICODE;
        return input;
    }

    /// Characters in text[0..end), a surrogate pair counted once
    static int Characters(string text, int end) {
        int count = 0;
        for (int i = 0; i < end; i++) {
            if (!char.IsLowSurrogate(text[i]) || i == 0 || !char.IsHighSurrogate(text[i - 1])) count++;
        }
        return count;
    }

    // --- Environment ---

    /// The environment a program started from the Start menu gets, as a JSON object: the system's,
    /// the user's and the session's variables, built fresh (CreateEnvironmentBlock, not inherited).
    /// An MCP client starts the server with a few variables only, 12 in the MCP SDK on Windows, and
    /// programs launched with them lack ProgramData, CommonProgramFiles and others: AutoCAD MEP
    /// started so crashed its licensing agent (measured on Windows 11).
    static string UserEnvironment() {
        IntPtr token;
        if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY | TOKEN_DUPLICATE, out token)) {
            throw new InvalidOperationException("OpenProcessToken failed with Windows error " + Marshal.GetLastWin32Error());
        }
        IntPtr block;
        try {
            if (!CreateEnvironmentBlock(out block, token, false)) {
                throw new InvalidOperationException("CreateEnvironmentBlock failed with Windows error " + Marshal.GetLastWin32Error());
            }
        } finally {
            CloseHandle(token);
        }
        try {
            // "NAME=value" strings, each ended by a null character, the block by an empty one
            var entries = new List<string>();
            IntPtr at = block;
            while (true) {
                string entry = Marshal.PtrToStringUni(at);
                if (string.IsNullOrEmpty(entry)) break;
                // Per-drive directories ("=C:=C:\") are no variables
                int separator = entry.IndexOf('=', 1);
                if (entry[0] != '=' && separator > 0) {
                    entries.Add(Json(entry.Substring(0, separator)) + ":" + Json(entry.Substring(separator + 1)));
                }
                at = new IntPtr(at.ToInt64() + 2L * (entry.Length + 1));
            }
            return "{" + string.Join(",", entries) + "}";
        } finally {
            DestroyEnvironmentBlock(block);
        }
    }

    // --- Windows ---

    static string WindowTitle(IntPtr hWnd) {
        var text = new StringBuilder(256);
        GetWindowText(hWnd, text, text.Capacity);
        return text.ToString();
    }

    /// Visible top-level windows with a title, front to back
    static string ListWindows() {
        IntPtr foreground = GetForegroundWindow();
        // One process snapshot instead of a lookup per window
        var processNames = new Dictionary<int, string>();
        foreach (var process in Process.GetProcesses()) {
            try { processNames[process.Id] = process.ProcessName; } catch { }
            process.Dispose();
        }

        var entries = new List<string>();
        EnumWindows((hWnd, lParam) => {
            if (!IsWindowVisible(hWnd)) return true;
            string title = WindowTitle(hWnd);
            if (title.Length == 0) return true;

            RECT rect;
            GetWindowRect(hWnd, out rect);
            uint pid;
            GetWindowThreadProcessId(hWnd, out pid);
            string processName;
            if (!processNames.TryGetValue((int)pid, out processName)) processName = "";

            entries.Add(string.Format(CultureInfo.InvariantCulture,
                "{{\"processName\":{0},\"title\":{1},\"x\":{2},\"y\":{3},\"width\":{4},\"height\":{5},\"isFocused\":{6},\"windowId\":{7}}}",
                Json(processName), Json(title), rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top,
                hWnd == foreground ? "true" : "false", (int)hWnd));
            return true;
        }, IntPtr.Zero);
        return "[" + string.Join(",", entries) + "]";
    }

    const int DWMWA_CLOAKED = 14;

    /// Cloaked by DWM: on another virtual desktop, among other reasons, while IsWindowVisible says yes
    static bool IsCloaked(IntPtr hWnd) {
        int cloaked;
        return DwmGetWindowAttribute(hWnd, DWMWA_CLOAKED, out cloaked, sizeof(int)) == 0 && cloaked != 0;
    }

    /// Where a window lies now, as ListWindows gives it, or null where it is not on screen: gone,
    /// minimized, or cloaked, which windows on another virtual desktop are. ListWindows keeps
    /// minimized and cloaked windows, both stay visible to IsWindowVisible, so a ref click asks here
    static string Frame(int handle) {
        IntPtr hWnd = new IntPtr(handle);
        if (!IsWindow(hWnd) || !IsWindowVisible(hWnd) || IsIconic(hWnd) || IsCloaked(hWnd)) return "null";
        RECT rect;
        if (!GetWindowRect(hWnd, out rect)) return "null";
        return string.Format(CultureInfo.InvariantCulture, "{{\"x\":{0},\"y\":{1},\"width\":{2},\"height\":{3}}}",
            rect.Left, rect.Top, rect.Right - rect.Left, rect.Bottom - rect.Top);
    }

    const string VirtualDesktopsKey = @"Software\Microsoft\Windows\CurrentVersion\Explorer\VirtualDesktops";

    /// The virtual desktops' IDs (32 hex digits each) in the order ctrl+win+left/right goes through
    /// them, and the position of the current one; -1 where the registry does not say. Windows 11 keeps
    /// both here (measured on Win-Dev: switching right went through VirtualDesktopIDs in order);
    /// Windows 10 keeps the current desktop per session elsewhere, and with one desktop the list may
    /// be missing
    static int CurrentDesktop(out string[] ids) {
        ids = new string[0];
        using (RegistryKey key = Registry.CurrentUser.OpenSubKey(VirtualDesktopsKey)) {
            if (key == null) return -1;
            byte[] list = key.GetValue("VirtualDesktopIDs") as byte[];
            byte[] current = key.GetValue("CurrentVirtualDesktop") as byte[];
            if (list == null || current == null || current.Length != 16 || list.Length % 16 != 0) return -1;
            string now = BitConverter.ToString(current).Replace("-", "");
            ids = new string[list.Length / 16];
            int index = -1;
            for (int i = 0; i < ids.Length; i++) {
                ids[i] = BitConverter.ToString(list, i * 16, 16).Replace("-", "");
                if (ids[i] == now) index = i;
            }
            return index;
        }
    }

    /// Before ctrl+win+left/right: "desktop <index> <ids>" where the registry names the current
    /// virtual desktop, so that desktop_key can wait for the one it goes to (AwaitDesktop); otherwise
    /// "windows <handles>", the windows on screen, one of which cloaks when the switch ends (AwaitCloak)
    static string BeforeSwitch() {
        string[] ids;
        int index = CurrentDesktop(out ids);
        if (index >= 0) return "desktop " + index.ToString(CultureInfo.InvariantCulture) + " " + string.Join(",", ids);
        return "windows " + ShownWindows();
    }

    /// Waits until the registry names the virtual desktop with the ID target as the current one and
    /// answers "switched <ms>", or after timeoutMs "timeout <index> <count>": the position it names
    /// then (-1 where it names none of its desktops) among how many. By ID, since a desktop added or
    /// removed during the wait shifts the positions. Measured on Win-Dev: the value changed within
    /// 40 ms after the last window of the desktop left behind was cloaked, also where that desktop had
    /// no window of its own and nothing cloaked; with queued presses it changes once per switch
    static string AwaitDesktop(int timeoutMs, string target) {
        var clock = Stopwatch.StartNew();
        while (true) {
            string[] ids;
            int index = CurrentDesktop(out ids);
            if (index >= 0 && ids[index] == target)
                return "switched " + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            if (clock.ElapsedMilliseconds >= timeoutMs)
                return string.Format(CultureInfo.InvariantCulture, "timeout {0} {1}", index, ids.Length);
            Thread.Sleep(25);
        }
    }

    /// The top-level windows on screen now (visible, not minimized, not cloaked) as handles separated
    /// by commas, titled or not: desktop_key hands them to AwaitCloak across a virtual desktop switch
    /// where the registry does not name the current desktop
    static string ShownWindows() {
        var handles = new List<string>();
        EnumWindows((hWnd, lParam) => {
            if (IsWindowVisible(hWnd) && !IsIconic(hWnd) && !IsCloaked(hWnd))
                handles.Add(((int)hWnd).ToString(CultureInfo.InvariantCulture));
            return true;
        }, IntPtr.Zero);
        return string.Join(",", handles);
    }

    /// Waits until one of the given windows is cloaked and answers "cloaked <ms>", or "timeout" after
    /// timeoutMs. Windows cloaks the windows of the desktop left behind only when the switch
    /// animation ends (about 0.9 s after ctrl+win+right on Win-Dev); until then a ref of one of them
    /// would pass Frame. Windows shown on all desktops (the taskbar) never cloak, and are harmless here
    static string AwaitCloak(int timeoutMs, string list) {
        var handles = new List<IntPtr>();
        foreach (string part in list.Split(new[] { ',' }, StringSplitOptions.RemoveEmptyEntries))
            handles.Add(new IntPtr(int.Parse(part, CultureInfo.InvariantCulture)));
        var clock = Stopwatch.StartNew();
        while (true) {
            foreach (IntPtr hWnd in handles)
                if (IsWindow(hWnd) && IsCloaked(hWnd))
                    return "cloaked " + clock.ElapsedMilliseconds.ToString(CultureInfo.InvariantCulture);
            if (clock.ElapsedMilliseconds >= timeoutMs) return "timeout";
            Thread.Sleep(25);
        }
    }

    /// The foreground window as listed by ListWindows, or null when that would not list it
    static string ActiveWindow() {
        IntPtr foreground = GetForegroundWindow();
        if (foreground == IntPtr.Zero || !IsWindowVisible(foreground)) return "null";
        string title = WindowTitle(foreground);
        if (title.Length == 0) return "null";
        // A dialog belongs to the window it was opened for, which is the one expectWindow likely
        // names: AutoCAD MEP's file dialog in front of the drawing. The farthest owner that is
        // shown with a title: a Delphi main form's owner is its hidden application window
        string owner = "";
        foreach (IntPtr candidate in Owners(foreground)) {
            if (!IsWindowVisible(candidate)) continue;
            string ownerTitle = WindowTitle(candidate);
            if (ownerTitle.Length > 0) owner = ",\"owner\":" + Json(ownerTitle);
        }
        return "{\"id\":" + ((int)foreground).ToString(CultureInfo.InvariantCulture) + ",\"title\":" + Json(title) + owner + "}";
    }

    /// The main window of the first process by name whose title contains the text, like the
    /// former Get-Process | Where-Object MainWindowTitle -like. Answers "focused", "not found",
    /// or "refused" and the window that stays active (JSON, as from ActiveWindow)
    static string Focus(string title) {
        Process[] processes = Process.GetProcesses();
        Array.Sort(processes, (a, b) => {
            int byName = string.Compare(a.ProcessName, b.ProcessName, StringComparison.OrdinalIgnoreCase);
            return byName != 0 ? byName : a.Id.CompareTo(b.Id);
        });
        IntPtr target = IntPtr.Zero;
        foreach (var process in processes) {
            try {
                if (target == IntPtr.Zero && process.MainWindowHandle != IntPtr.Zero
                    && process.MainWindowTitle.IndexOf(title, StringComparison.OrdinalIgnoreCase) >= 0) {
                    target = process.MainWindowHandle;
                }
            } catch {
                // Processes of other users, or ended meanwhile
            }
            process.Dispose();
        }
        if (target == IntPtr.Zero) return "not found";
        // A minimized window comes back; a maximized one stays maximized
        if (IsIconic(target)) ShowWindow(target, SW_RESTORE);
        return BringToFront(target) ? "focused" : "refused " + ActiveWindow();
    }

    /// SetForegroundWindow, checked. Windows refuses it while the user works in another app
    /// (foreground lock); attached to the input of the foreground window's thread it is allowed.
    static bool BringToFront(IntPtr target) {
        if (SetForegroundWindow(target) && WaitForForeground(target)) return true;

        uint pid;
        uint foregroundThread = GetWindowThreadProcessId(GetForegroundWindow(), out pid);
        uint ownThread = GetCurrentThreadId();
        // Fails for windows of elevated processes, among others; then the answer says so
        if (foregroundThread != 0 && foregroundThread != ownThread && AttachThreadInput(ownThread, foregroundThread, true)) {
            try {
                BringWindowToTop(target);
                SetForegroundWindow(target);
            } finally {
                AttachThreadInput(ownThread, foregroundThread, false);
            }
        }
        return WaitForForeground(target);
    }

    /// The switch completes asynchronously, Chrome took over 0.1 s (measured); in between there
    /// may be no foreground window at all
    static bool WaitForForeground(IntPtr target) {
        for (int waited = 0; ; waited += 10) {
            if (InFront(target)) return true;
            if (waited >= 500) return false;
            Thread.Sleep(10);
        }
    }

    /// The target is in front, or a window it owns: a modal dialog, or the main form of a Delphi
    /// program, whose owner is the application window Process.MainWindowHandle names. Either way
    /// the program is in front, also with an owned window that was in front already (a Find
    /// dialog); desktop_type names the window it typed into.
    static bool InFront(IntPtr target) {
        IntPtr foreground = GetForegroundWindow();
        return foreground == target || (foreground != IntPtr.Zero && Owners(foreground).Contains(target));
    }

    /// The windows that own this one, nearest first. Not GetAncestor(GA_ROOTOWNER): it follows the
    /// owners of WS_POPUP windows only and returned an owned WinForms form itself (measured).
    static List<IntPtr> Owners(IntPtr window) {
        var owners = new List<IntPtr>();
        // Owner chains are short; the bound only guards against a cycle
        for (IntPtr owner = GetWindow(window, GW_OWNER); owner != IntPtr.Zero && owners.Count < 32; owner = GetWindow(owner, GW_OWNER)) {
            owners.Add(owner);
        }
        return owners;
    }

    // --- Monitors and capture ---

    class Monitor {
        public string Name;
        public RECT Bounds;
        public bool Primary;
    }

    static List<Monitor> GetMonitors() {
        var monitors = new List<Monitor>();
        EnumDisplayMonitors(IntPtr.Zero, IntPtr.Zero, (IntPtr handle, IntPtr hdc, ref RECT bounds, IntPtr data) => {
            var info = new MONITORINFOEX();
            info.Size = Marshal.SizeOf(typeof(MONITORINFOEX));
            if (!GetMonitorInfo(handle, ref info)) return true;
            var monitor = new Monitor();
            monitor.Name = info.DeviceName;
            monitor.Bounds = info.Monitor;
            monitor.Primary = (info.Flags & MONITORINFOF_PRIMARY) != 0;
            monitors.Add(monitor);
            return true;
        }, IntPtr.Zero);
        return monitors;
    }

    static string ListMonitors() {
        var entries = new List<string>();
        foreach (var m in GetMonitors()) {
            entries.Add(string.Format(CultureInfo.InvariantCulture,
                "{{\"name\":{0},\"x\":{1},\"y\":{2},\"width\":{3},\"height\":{4}}}",
                Json(m.Name), m.Bounds.Left, m.Bounds.Top, m.Bounds.Right - m.Bounds.Left, m.Bounds.Bottom - m.Bounds.Top));
        }
        return "[" + string.Join(",", entries) + "]";
    }

    /// One monitor (the primary one if deviceName is empty) as PNG file; false if it is not there
    static bool Capture(string path, string deviceName) {
        Monitor target = null;
        foreach (var m in GetMonitors()) {
            bool match = deviceName.Length == 0
                ? m.Primary
                : string.Equals(m.Name, deviceName, StringComparison.OrdinalIgnoreCase);
            if (match) { target = m; break; }
        }
        if (target == null) return false;

        int width = target.Bounds.Right - target.Bounds.Left;
        int height = target.Bounds.Bottom - target.Bounds.Top;
        using (var bitmap = new Bitmap(width, height, PixelFormat.Format32bppRgb))
        using (var graphics = Graphics.FromImage(bitmap)) {
            graphics.CopyFromScreen(target.Bounds.Left, target.Bounds.Top, 0, 0, new Size(width, height));
            bitmap.Save(path, ImageFormat.Png);
        }
        return true;
    }

    // --- UI Automation ---

    static string ReadTree(string windowTitle, int maxDepth) {
        AutomationElement root = null;
        if (windowTitle.Length == 0) {
            // None for a moment while the foreground changes (wait for it, as focus does), none
            // at all while the desktop is locked. An error rather than an empty tree, which would
            // also throw away the refs of the previous read
            IntPtr foreground = GetForegroundWindow();
            for (int waited = 0; foreground == IntPtr.Zero && waited < 500; waited += 10) {
                Thread.Sleep(10);
                foreground = GetForegroundWindow();
            }
            if (foreground == IntPtr.Zero) throw new ProtocolException("no window is in front");
            root = AutomationElement.FromHandle(foreground);
        } else {
            var windows = AutomationElement.RootElement.FindAll(TreeScope.Children, Condition.TrueCondition);
            foreach (AutomationElement window in windows) {
                try {
                    string name = window.Current.Name ?? "";
                    if (name.IndexOf(windowTitle, StringComparison.OrdinalIgnoreCase) >= 0) {
                        root = window;
                        break;
                    }
                } catch { }
            }
            if (root == null) return "[]";
        }
        string json = ReadElement(root, 0, maxDepth);
        if (json == null) return "[]";
        // The window's handle, its ID in the window list, so a ref click can look up where the
        // window lies now and follow it when it moved
        int handle = 0;
        try { handle = root.Current.NativeWindowHandle; } catch { }
        if (handle != 0) json = "{\"windowId\":" + handle.ToString(CultureInfo.InvariantCulture) + "," + json.Substring(1);
        return "[" + json + "]";
    }

    static string ReadElement(AutomationElement element, int depth, int maxDepth) {
        if (element == null || depth > maxDepth) return null;
        try {
            var current = element.Current;
            string role = "Unknown";
            if (current.ControlType != null && current.ControlType.ProgrammaticName != null)
                role = current.ControlType.ProgrammaticName.Replace("ControlType.", "");
            string description = null;
            try { description = current.HelpText; } catch { }

            string value = null;
            try {
                object pattern;
                if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
                    value = ((ValuePattern)pattern).Current.Value;
                }
            } catch { }

            var rect = current.BoundingRectangle;
            string position = rect.IsEmpty ? "null" : string.Format(CultureInfo.InvariantCulture, "[{0},{1}]", (int)rect.X, (int)rect.Y);
            string size = rect.IsEmpty ? "null" : string.Format(CultureInfo.InvariantCulture, "[{0},{1}]", (int)rect.Width, (int)rect.Height);

            var children = new List<string>();
            if (depth < maxDepth) {
                try {
                    foreach (AutomationElement child in element.FindAll(TreeScope.Children, Condition.TrueCondition)) {
                        string childJson = ReadElement(child, depth + 1, maxDepth);
                        if (childJson != null) children.Add(childJson);
                    }
                } catch { }
            }

            return string.Format(
                "{{\"role\":{0},\"title\":{1},\"description\":{2},\"value\":{3},\"enabled\":{4},\"position\":{5},\"size\":{6},\"children\":[{7}]}}",
                Json(role), Json(current.Name ?? ""),
                string.IsNullOrEmpty(description) ? "null" : Json(description),
                value != null ? Json(value) : "null",
                current.IsEnabled ? "true" : "false",
                position, size, string.Join(",", children));
        } catch {
            return null;
        }
    }

    // --- Output ---

    /// A JSON string literal; control characters are escaped, so an answer stays on one line
    static string Json(string text) {
        var json = new StringBuilder(text.Length + 2);
        json.Append('"');
        foreach (char c in text) {
            switch (c) {
                case '"': json.Append("\\\""); break;
                case '\\': json.Append("\\\\"); break;
                default:
                    // Also U+2028/U+2029; as char literals the C# 5 compiler takes them for line breaks
                    if (c < ' ' || c == (char)0x2028 || c == (char)0x2029) json.AppendFormat("\\u{0:x4}", (int)c);
                    else json.Append(c);
                    break;
            }
        }
        json.Append('"');
        return json.ToString();
    }

    static string OneLine(string text) {
        return text.Replace("\r", " ").Replace("\n", " ");
    }
}
