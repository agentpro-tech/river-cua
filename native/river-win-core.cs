// RIVER CUA 4.5 — Native Windows UIAutomation + Win32 + PrintWindow Daemon (C# 5.0 / .NET Framework 4.x)
// Zero external dependencies · Compiles in <1s with built-in Windows csc.exe (x64 & ARM64)
// Dual-mode single binary:
//   1. Stdio JSON-lines daemon (default): used when river-cua runs natively on Windows (win32)
//   2. Authenticated HTTP JSON-RPC daemon (--serve --port 5960 --bind 0.0.0.0 --token-file <path>):
//      runs persistently inside Session 1 Interactive Desktop for <15ms cross-host VM/LAN automation!
//
// Capabilities:
//   - Per-Monitor V2 DPI Awareness (exact pixel coordinates at 100%/125%/150%/200% scaling)
//   - Native UIAutomation tree walk with standardized roles, AutomationId, patterns & password redaction
//   - Background-first actions: InvokePattern / TogglePattern / SelectionItemPattern / ValuePattern
//   - 100% Vietnamese / Unicode typing via ValuePattern or Win32 SendInput KEYEVENTF_UNICODE
//   - Hard password protection: blocks typing into any IsPassword=true control at the native engine layer
//   - Background window screenshot via PrintWindow(PW_RENDERFULLCONTENT) with GDI BitBlt fallback
//   - Full mouse (click/double/right/hover/modifiers/hold/scroll/drag), keyboard chords, menu navigation,
//     window control (focus/min/max/restore/move/close), and Session-1 app/URI launcher!

using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Forms;

namespace RiverWinCore
{
    internal static class NativeWin32
    {
        public const uint INPUT_MOUSE = 0;
        public const uint INPUT_KEYBOARD = 1;

        public const uint MOUSEEVENTF_MOVE = 0x0001;
        public const uint MOUSEEVENTF_LEFTDOWN = 0x0002;
        public const uint MOUSEEVENTF_LEFTUP = 0x0004;
        public const uint MOUSEEVENTF_RIGHTDOWN = 0x0008;
        public const uint MOUSEEVENTF_RIGHTUP = 0x0010;
        public const uint MOUSEEVENTF_WHEEL = 0x0800;
        public const uint MOUSEEVENTF_HWHEEL = 0x1000;
        public const uint MOUSEEVENTF_VIRTUALDESK = 0x4000;
        public const uint MOUSEEVENTF_ABSOLUTE = 0x8000;

        public const uint KEYEVENTF_EXTENDEDKEY = 0x0001;
        public const uint KEYEVENTF_KEYUP = 0x0002;
        public const uint KEYEVENTF_UNICODE = 0x0004;

        public const int SM_XVIRTUALSCREEN = 76;
        public const int SM_YVIRTUALSCREEN = 77;
        public const int SM_CXVIRTUALSCREEN = 78;
        public const int SM_CYVIRTUALSCREEN = 79;

        public const int SW_HIDE = 0;
        public const int SW_SHOWNORMAL = 1;
        public const int SW_SHOWMINIMIZED = 2;
        public const int SW_SHOWMAXIMIZED = 3;
        public const int SW_SHOWNOACTIVATE = 4;
        public const int SW_SHOW = 5;
        public const int SW_MINIMIZE = 6;
        public const int SW_RESTORE = 9;

        public const uint WM_CLOSE = 0x0010;
        public const uint PW_RENDERFULLCONTENT = 0x00000002;
        public const int DWMWA_CLOAKED = 14;
        public const int DWMWA_EXTENDED_FRAME_BOUNDS = 9;

        public delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [StructLayout(LayoutKind.Sequential)]
        public struct RECT
        {
            public int Left, Top, Right, Bottom;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct POINT
        {
            public int X, Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct INPUT
        {
            public uint type;
            public InputUnion U;
        }

        [StructLayout(LayoutKind.Explicit)]
        public struct InputUnion
        {
            [FieldOffset(0)] public MOUSEINPUT mi;
            [FieldOffset(0)] public KEYBDINPUT ki;
            [FieldOffset(0)] public HARDWAREINPUT hi;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct MOUSEINPUT
        {
            public int dx;
            public int dy;
            public uint mouseData;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct KEYBDINPUT
        {
            public ushort wVk;
            public ushort wScan;
            public uint dwFlags;
            public uint time;
            public UIntPtr dwExtraInfo;
        }

        [StructLayout(LayoutKind.Sequential)]
        public struct HARDWAREINPUT
        {
            public uint uMsg;
            public ushort wParamL;
            public ushort wParamH;
        }

        [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);
        [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
        [DllImport("user32.dll")] public static extern uint GetDpiForWindow(IntPtr hwnd);
        [DllImport("user32.dll")] public static extern bool EnumWindows(EnumWindowsProc lpEnumFunc, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool IsZoomed(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowText(IntPtr hWnd, StringBuilder lpString, int nMaxCount);
        [DllImport("user32.dll")] public static extern int GetWindowTextLength(IntPtr hWnd);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassName(IntPtr hWnd, StringBuilder lpClassName, int nMaxCount);
        [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint lpdwProcessId);
        [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
        [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
        [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool BringWindowToTop(IntPtr hWnd);
        [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hWnd, int nCmdShow);
        [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr hWnd, IntPtr hWndInsertAfter, int X, int Y, int cx, int cy, uint uFlags);
        [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hWnd, uint Msg, IntPtr wParam, IntPtr lParam);
        [DllImport("user32.dll")] public static extern bool AttachThreadInput(uint idAttach, uint idAttachTo, bool fAttach);
        [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hwnd, IntPtr hdcBlt, uint nFlags);
        [DllImport("user32.dll")] public static extern uint SendInput(uint nInputs, INPUT[] pInputs, int cbSize);
        [DllImport("user32.dll")] public static extern int GetSystemMetrics(int nIndex);
        [DllImport("user32.dll")] public static extern bool GetCursorPos(out POINT lpPoint);
        [DllImport("user32.dll")] public static extern bool SetCursorPos(int X, int Y);
        [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int dwProcessId);
        [DllImport("kernel32.dll")] public static extern uint GetCurrentThreadId();
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out int pvAttribute, int cbAttribute);
        [DllImport("dwmapi.dll")] public static extern int DwmGetWindowAttribute(IntPtr hwnd, int dwAttribute, out RECT pvAttribute, int cbAttribute);
    }

    internal sealed class CachedElement
    {
        public int Index;
        public AutomationElement Element;
        public string Role;
        public string ControlType;
        public string Label;
        public string AutomationId;
        public bool IsPassword;
        public int X, Y, W, H;
    }

    internal sealed class CachedSnapshot
    {
        public long Hwnd;
        public DateTime CreatedAt;
        public int WinX, WinY, WinW, WinH;
        public Dictionary<int, CachedElement> ByIndex = new Dictionary<int, CachedElement>();
    }

    public static class Program
    {
        private static readonly DateTime StartedAt = DateTime.UtcNow;
        private static readonly object InputLock = new object();
        private static readonly object CacheLock = new object();
        private static readonly Dictionary<long, CachedSnapshot> Snapshots = new Dictionary<long, CachedSnapshot>();
        private static readonly JavaScriptSerializer Json = CreateSerializer();
        private static readonly Dictionary<string, ushort> VkMap = BuildVkMap();
        private static readonly HashSet<ushort> ExtendedVks = new HashSet<ushort>(new ushort[] {
            0x21, 0x22, 0x23, 0x24, 0x25, 0x26, 0x27, 0x28, 0x2D, 0x2E, 0x5B, 0x5C, 0xA3, 0xA5
        });

        private static JavaScriptSerializer CreateSerializer()
        {
            var s = new JavaScriptSerializer();
            s.MaxJsonLength = int.MaxValue;
            s.RecursionLimit = 64;
            return s;
        }

        private static Dictionary<string, ushort> BuildVkMap()
        {
            var m = new Dictionary<string, ushort>(StringComparer.OrdinalIgnoreCase);
            m["backspace"] = 0x08; m["bksp"] = 0x08;
            m["tab"] = 0x09;
            m["enter"] = 0x0D; m["return"] = 0x0D;
            m["shift"] = 0x10; m["ctrl"] = 0x11; m["control"] = 0x11;
            m["alt"] = 0x12; m["option"] = 0x12; m["opt"] = 0x12; m["menu"] = 0x12;
            m["pause"] = 0x13; m["capslock"] = 0x14;
            m["esc"] = 0x1B; m["escape"] = 0x1B;
            m["space"] = 0x20;
            m["pageup"] = 0x21; m["pgup"] = 0x21;
            m["pagedown"] = 0x22; m["pgdn"] = 0x22;
            m["end"] = 0x23; m["home"] = 0x24;
            m["left"] = 0x25; m["up"] = 0x26; m["right"] = 0x27; m["down"] = 0x28;
            m["printscreen"] = 0x2C; m["insert"] = 0x2D; m["ins"] = 0x2D;
            m["delete"] = 0x2E; m["del"] = 0x2E; m["forwarddelete"] = 0x2E;
            m["win"] = 0x5B; m["lwin"] = 0x5B; m["super"] = 0x5B; m["meta"] = 0x5B; m["cmd"] = 0x5B; m["command"] = 0x5B;
            m["rwin"] = 0x5C;
            for (char c = '0'; c <= '9'; c++) m[c.ToString()] = (ushort)c;
            for (char c = 'a'; c <= 'z'; c++) m[c.ToString()] = (ushort)char.ToUpperInvariant(c);
            for (int f = 1; f <= 24; f++) m["f" + f] = (ushort)(0x6F + f);
            m[";"] = 0xBA; m["="] = 0xBB; m["+"] = 0xBB; m[","] = 0xBC; m["-"] = 0xBD; m["."] = 0xBE; m["/"] = 0xBF;
            m["`"] = 0xC0; m["["] = 0xDB; m["\\"] = 0xDC; m["]"] = 0xDD; m["'"] = 0xDE;
            return m;
        }

        [MTAThread]
        public static int Main(string[] args)
        {
            Console.InputEncoding = new UTF8Encoding(false);
            Console.OutputEncoding = new UTF8Encoding(false);
            EnableDpiAwareness();

            bool serve = false;
            string bind = "127.0.0.1";
            int port = 5960;
            string tokenFile = null;
            string tokenDirect = null;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i];
                if (a == "--serve") serve = true;
                else if (a == "--bind" && i + 1 < args.Length) bind = args[++i];
                else if (a == "--port" && i + 1 < args.Length) int.TryParse(args[++i], out port);
                else if (a == "--token-file" && i + 1 < args.Length) tokenFile = args[++i];
                else if (a == "--token" && i + 1 < args.Length) tokenDirect = args[++i];
            }

            if (serve)
            {
                string token = tokenDirect;
                if (string.IsNullOrEmpty(token) && !string.IsNullOrEmpty(tokenFile) && File.Exists(tokenFile))
                {
                    token = File.ReadAllText(tokenFile, Encoding.UTF8).Trim();
                }
                if (string.IsNullOrEmpty(token))
                {
                    Console.Error.WriteLine("river-win-core: --token or existing --token-file required in --serve mode");
                    return 2;
                }
                RunHttpServer(bind, port, token);
                return 0;
            }

            RunStdioDaemon();
            return 0;
        }

        private static void EnableDpiAwareness()
        {
            try
            {
                // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = (IntPtr)(-4)
                if (!NativeWin32.SetProcessDpiAwarenessContext(new IntPtr(-4)))
                {
                    NativeWin32.SetProcessDPIAware();
                }
            }
            catch
            {
                try { NativeWin32.SetProcessDPIAware(); } catch { }
            }
        }

        private static void RunStdioDaemon()
        {
            var ready = new Dictionary<string, object>();
            ready["ev"] = "ready";
            ready["engine"] = "river-win-core";
            ready["version"] = "4.5.0";
            ready["os"] = Environment.OSVersion.VersionString;
            ready["arch"] = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "unknown";
            ready["host"] = Environment.MachineName;
            ready["user"] = Environment.UserName;
            ready["session_id"] = Process.GetCurrentProcess().SessionId;
            ready["screen"] = GetScreenSize();
            Console.Out.WriteLine(Json.Serialize(ready));
            Console.Out.Flush();

            string line;
            while ((line = Console.In.ReadLine()) != null)
            {
                line = line.Trim();
                if (line.Length == 0) continue;
                var resp = HandleJsonString(line);
                if (resp == null) break;
                Console.Out.WriteLine(Json.Serialize(resp));
                Console.Out.Flush();
            }
        }

        private static bool ConstantTimeEquals(string a, string b)
        {
            if (string.IsNullOrEmpty(a) || string.IsNullOrEmpty(b)) return false;
            byte[] ba = Encoding.UTF8.GetBytes(a);
            byte[] bb = Encoding.UTF8.GetBytes(b);
            if (ba.Length != bb.Length) return false;
            int diff = 0;
            for (int i = 0; i < ba.Length; i++) diff |= ba[i] ^ bb[i];
            return diff == 0;
        }

        private static void RunHttpServer(string bind, int port, string token)
        {
            var listener = new HttpListener();
            string hostPrefix = (bind == "0.0.0.0" || bind == "*") ? "+" : bind;
            string prefix = string.Format("http://{0}:{1}/", hostPrefix, port);
            listener.Prefixes.Add(prefix);
            try
            {
                listener.Start();
            }
            catch (HttpListenerException ex)
            {
                // If '+' fails due to URLACL (non-admin), fall back cleanly to 127.0.0.1!
                if (hostPrefix == "+")
                {
                    listener = new HttpListener();
                    prefix = string.Format("http://127.0.0.1:{0}/", port);
                    listener.Prefixes.Add(prefix);
                    listener.Start();
                }
                else
                {
                    Console.Error.WriteLine("river-win-core HTTP start failed: " + ex.Message);
                    throw;
                }
            }

            Console.Out.WriteLine(Json.Serialize(new Dictionary<string, object> {
                { "ev", "listening" },
                { "engine", "river-win-core" },
                { "version", "4.5.0" },
                { "prefix", prefix },
                { "session_id", Process.GetCurrentProcess().SessionId },
                { "pid", Process.GetCurrentProcess().Id }
            }));
            Console.Out.Flush();

            while (listener.IsListening)
            {
                HttpListenerContext ctx;
                try { ctx = listener.GetContext(); }
                catch { break; }
                ThreadPool.QueueUserWorkItem(delegate { HandleHttpRequest(ctx, token); });
            }
        }

        private static void WriteJson(HttpListenerResponse resp, int statusCode, object payload)
        {
            byte[] data = Encoding.UTF8.GetBytes(Json.Serialize(payload));
            resp.StatusCode = statusCode;
            resp.ContentType = "application/json; charset=utf-8";
            resp.ContentLength64 = data.Length;
            try
            {
                resp.OutputStream.Write(data, 0, data.Length);
                resp.OutputStream.Close();
            }
            catch { }
        }

        private static void HandleHttpRequest(HttpListenerContext ctx, string expectedToken)
        {
            try
            {
                string path = (ctx.Request.Url != null ? ctx.Request.Url.AbsolutePath : "/").TrimEnd('/').ToLowerInvariant();
                if (path == "/health" && ctx.Request.HttpMethod == "GET")
                {
                    var h = BuildStatus();
                    h["auth_required"] = true;
                    WriteJson(ctx.Response, 200, h);
                    return;
                }

                string auth = ctx.Request.Headers["Authorization"] ?? "";
                string supplied = auth.StartsWith("Bearer ", StringComparison.OrdinalIgnoreCase)
                    ? auth.Substring(7).Trim()
                    : "";
                if (!ConstantTimeEquals(supplied, expectedToken))
                {
                    WriteJson(ctx.Response, 401, new Dictionary<string, object> { { "ok", false }, { "error", "unauthorized" } });
                    return;
                }

                if (path == "/rpc" && ctx.Request.HttpMethod == "POST")
                {
                    string body;
                    using (var sr = new StreamReader(ctx.Request.InputStream, Encoding.UTF8))
                    {
                        body = sr.ReadToEnd();
                    }
                    var result = HandleJsonString(body);
                    if (result == null)
                    {
                        WriteJson(ctx.Response, 200, new Dictionary<string, object> { { "ok", true }, { "quitting", true } });
                        ThreadPool.QueueUserWorkItem(delegate { Thread.Sleep(150); Environment.Exit(0); });
                        return;
                    }
                    WriteJson(ctx.Response, 200, result);
                    return;
                }

                WriteJson(ctx.Response, 404, new Dictionary<string, object> { { "ok", false }, { "error", "not_found" } });
            }
            catch (Exception ex)
            {
                WriteJson(ctx.Response, 500, new Dictionary<string, object> { { "ok", false }, { "error", ex.Message } });
            }
        }

        private static Dictionary<string, object> HandleJsonString(string raw)
        {
            var sw = Stopwatch.StartNew();
            object reqId = null;
            try
            {
                var req = Json.Deserialize<Dictionary<string, object>>(raw);
                if (req == null) return Err(null, "invalid_json", sw);
                req.TryGetValue("id", out reqId);
                string cmd = GetStr(req, "cmd", "").ToLowerInvariant();
                if (cmd == "quit" || cmd == "exit") return null;
                var res = Dispatch(cmd, req);
                if (reqId != null) res["id"] = reqId;
                res["ms"] = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
                return res;
            }
            catch (Exception ex)
            {
                return Err(reqId, ex.Message, sw);
            }
        }

        private static Dictionary<string, object> Err(object id, string msg, Stopwatch sw)
        {
            var d = new Dictionary<string, object>();
            if (id != null) d["id"] = id;
            d["ok"] = false;
            d["error"] = msg;
            d["ms"] = Math.Round(sw.Elapsed.TotalMilliseconds, 2);
            return d;
        }

        private static Dictionary<string, object> Dispatch(string cmd, Dictionary<string, object> req)
        {
            switch (cmd)
            {
                case "ping":
                case "status":
                    return BuildStatus();
                case "windows":
                    return CmdWindows(req);
                case "tree":
                    return CmdTree(req);
                case "click":
                    return CmdClick(req);
                case "type":
                    return CmdType(req);
                case "key":
                    return CmdKey(req);
                case "menu":
                    return CmdMenu(req);
                case "scroll":
                    return CmdScroll(req);
                case "drag":
                    return CmdDrag(req);
                case "capture":
                    return CmdCapture(req);
                case "launch":
                    return CmdLaunch(req);
                case "window_control":
                    return CmdWindowControl(req);
                default:
                    return new Dictionary<string, object> { { "ok", false }, { "error", "unknown_cmd:" + cmd } };
            }
        }

        // ── Helpers ────────────────────────────────────────────────────────────
        private static int[] GetScreenSize()
        {
            int w = NativeWin32.GetSystemMetrics(NativeWin32.SM_CXVIRTUALSCREEN);
            int h = NativeWin32.GetSystemMetrics(NativeWin32.SM_CYVIRTUALSCREEN);
            if (w <= 0 || h <= 0)
            {
                var b = Screen.PrimaryScreen.Bounds;
                w = b.Width; h = b.Height;
            }
            return new int[] { w, h };
        }

        private static Dictionary<string, object> BuildStatus()
        {
            IntPtr fg = NativeWin32.GetForegroundWindow();
            var d = new Dictionary<string, object>();
            d["ok"] = true;
            d["engine"] = "river-win-core";
            d["version"] = "4.5.0";
            d["os"] = Environment.OSVersion.VersionString;
            d["arch"] = Environment.GetEnvironmentVariable("PROCESSOR_ARCHITECTURE") ?? "unknown";
            d["host"] = Environment.MachineName;
            d["user"] = Environment.UserName;
            d["session_id"] = Process.GetCurrentProcess().SessionId;
            d["pid"] = Process.GetCurrentProcess().Id;
            d["screen"] = GetScreenSize();
            d["uptime_s"] = Math.Round((DateTime.UtcNow - StartedAt).TotalSeconds, 1);
            if (fg != IntPtr.Zero)
            {
                d["front_hwnd"] = fg.ToInt64();
                d["front_title"] = GetWindowTitle(fg);
                d["front_process"] = GetProcessName(fg);
            }
            return d;
        }

        private static string GetStr(Dictionary<string, object> d, string key, string defVal)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v);
            return defVal;
        }

        private static int GetInt(Dictionary<string, object> d, string key, int defVal)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                int res;
                if (int.TryParse(Convert.ToString(v), out res)) return res;
                double dbl;
                if (double.TryParse(Convert.ToString(v), out dbl)) return (int)Math.Round(dbl);
            }
            return defVal;
        }

        private static long GetLong(Dictionary<string, object> d, string key, long defVal)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                long res;
                if (long.TryParse(Convert.ToString(v), out res)) return res;
            }
            return defVal;
        }

        private static double GetDouble(Dictionary<string, object> d, string key, double defVal)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                double res;
                if (double.TryParse(Convert.ToString(v), System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out res))
                    return res;
            }
            return defVal;
        }

        private static bool GetBool(Dictionary<string, object> d, string key, bool defVal)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                if (v is bool) return (bool)v;
                bool b;
                if (bool.TryParse(Convert.ToString(v), out b)) return b;
            }
            return defVal;
        }

        private static List<string> GetStrList(Dictionary<string, object> d, string key)
        {
            var list = new List<string>();
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null)
            {
                var enumerable = v as IEnumerable;
                if (enumerable != null && !(v is string))
                {
                    foreach (var item in enumerable)
                    {
                        if (item != null) list.Add(Convert.ToString(item));
                    }
                }
                else if (v is string)
                {
                    string s = ((string)v).Trim();
                    if (s.Length > 0) list.Add(s);
                }
            }
            return list;
        }

        private static double[] GetDoubleArray(Dictionary<string, object> d, string key)
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v is IEnumerable && !(v is string))
            {
                var arr = new List<double>();
                foreach (var item in (IEnumerable)v)
                {
                    double val;
                    if (item != null && double.TryParse(Convert.ToString(item), System.Globalization.NumberStyles.Any, System.Globalization.CultureInfo.InvariantCulture, out val))
                        arr.Add(val);
                }
                return arr.ToArray();
            }
            return null;
        }

        private static string GetWindowTitle(IntPtr hwnd)
        {
            int len = NativeWin32.GetWindowTextLength(hwnd);
            if (len <= 0) return "";
            var sb = new StringBuilder(len + 2);
            NativeWin32.GetWindowText(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static string GetWindowClass(IntPtr hwnd)
        {
            var sb = new StringBuilder(256);
            NativeWin32.GetClassName(hwnd, sb, sb.Capacity);
            return sb.ToString();
        }

        private static uint GetWindowPid(IntPtr hwnd)
        {
            uint pid;
            NativeWin32.GetWindowThreadProcessId(hwnd, out pid);
            return pid;
        }

        private static string GetProcessName(IntPtr hwnd)
        {
            uint pid = GetWindowPid(hwnd);
            if (pid == 0) return "";
            try { return Process.GetProcessById((int)pid).ProcessName; }
            catch { return ""; }
        }

        private static bool IsCloaked(IntPtr hwnd)
        {
            int cloaked = 0;
            try
            {
                if (NativeWin32.DwmGetWindowAttribute(hwnd, NativeWin32.DWMWA_CLOAKED, out cloaked, Marshal.SizeOf(typeof(int))) == 0)
                    return cloaked != 0;
            }
            catch { }
            return false;
        }

        private static NativeWin32.RECT GetWinRect(IntPtr hwnd)
        {
            NativeWin32.RECT r;
            if (NativeWin32.DwmGetWindowAttribute(hwnd, NativeWin32.DWMWA_EXTENDED_FRAME_BOUNDS, out r, Marshal.SizeOf(typeof(NativeWin32.RECT))) == 0
                && (r.Right - r.Left) > 0 && (r.Bottom - r.Top) > 0)
            {
                return r;
            }
            NativeWin32.GetWindowRect(hwnd, out r);
            return r;
        }

        private static Dictionary<string, object> WindowToDict(IntPtr hwnd, IntPtr fg)
        {
            var r = GetWinRect(hwnd);
            uint pid = GetWindowPid(hwnd);
            string proc = "";
            try { proc = Process.GetProcessById((int)pid).ProcessName; } catch { }
            uint dpi = 96;
            try { dpi = NativeWin32.GetDpiForWindow(hwnd); } catch { }
            return new Dictionary<string, object> {
                { "window_id", hwnd.ToInt64() },
                { "hwnd", hwnd.ToInt64() },
                { "pid", (int)pid },
                { "process", proc },
                { "app", proc },
                { "title", GetWindowTitle(hwnd) },
                { "class", GetWindowClass(hwnd) },
                { "minimized", NativeWin32.IsIconic(hwnd) },
                { "maximized", NativeWin32.IsZoomed(hwnd) },
                { "active", hwnd == fg },
                { "dpi", (int)dpi },
                { "frame", new Dictionary<string, object> {
                    { "x", r.Left }, { "y", r.Top },
                    { "w", Math.Max(0, r.Right - r.Left) },
                    { "h", Math.Max(0, r.Bottom - r.Top) }
                }}
            };
        }

        private static List<IntPtr> EnumVisibleWindows()
        {
            var list = new List<IntPtr>();
            NativeWin32.EnumWindows(delegate(IntPtr hWnd, IntPtr lParam)
            {
                if (!NativeWin32.IsWindowVisible(hWnd)) return true;
                if (IsCloaked(hWnd)) return true;
                string title = GetWindowTitle(hWnd);
                if (string.IsNullOrWhiteSpace(title)) return true;
                var r = GetWinRect(hWnd);
                if (!NativeWin32.IsIconic(hWnd) && ((r.Right - r.Left) < 20 || (r.Bottom - r.Top) < 20)) return true;
                string cls = GetWindowClass(hWnd);
                if (cls == "Progman" || cls == "WorkerW" || cls == "Windows.UI.Core.CoreWindow") return true;
                list.Add(hWnd);
                return true;
            }, IntPtr.Zero);
            return list;
        }

        private static IntPtr ResolveTargetWindow(Dictionary<string, object> req)
        {
            long wid = GetLong(req, "window_id", 0);
            if (wid == 0) wid = GetLong(req, "hwnd", 0);
            if (wid != 0)
            {
                IntPtr p = new IntPtr(wid);
                if (NativeWin32.IsWindow(p)) return p;
            }

            string app = GetStr(req, "app", "").Trim();
            string title = GetStr(req, "title", "").Trim();
            if (app.Length == 0 && title.Length == 0)
            {
                return NativeWin32.GetForegroundWindow();
            }

            var wins = EnumVisibleWindows();
            string appLow = app.ToLowerInvariant().Replace(".exe", "");
            string titleLow = title.ToLowerInvariant();

            IntPtr best = IntPtr.Zero;
            int bestScore = -1;
            foreach (var h in wins)
            {
                string proc = GetProcessName(h).ToLowerInvariant();
                string t = GetWindowTitle(h).ToLowerInvariant();
                int score = 0;

                if (appLow.Length > 0)
                {
                    if (proc == appLow) score += 100;
                    else if (proc.Contains(appLow)) score += 60;
                    else if (t == appLow) score += 85;
                    else if (t.Contains(appLow)) score += 50;
                    else continue;
                }
                if (titleLow.Length > 0)
                {
                    if (t == titleLow) score += 100;
                    else if (t.Contains(titleLow)) score += 65;
                    else continue;
                }
                if (!NativeWin32.IsIconic(h)) score += 10;
                if (h == NativeWin32.GetForegroundWindow()) score += 5;

                if (score > bestScore) { bestScore = score; best = h; }
            }
            return best;
        }

        private static void BringWindowForward(IntPtr hwnd)
        {
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd)) return;
            if (NativeWin32.IsIconic(hwnd))
            {
                NativeWin32.ShowWindow(hwnd, NativeWin32.SW_RESTORE);
                Thread.Sleep(80);
            }
            IntPtr fg = NativeWin32.GetForegroundWindow();
            if (fg == hwnd) return;
            uint dummyPid;
            uint fgTid = fg != IntPtr.Zero ? NativeWin32.GetWindowThreadProcessId(fg, out dummyPid) : 0;
            uint curTid = NativeWin32.GetCurrentThreadId();
            uint tgtTid = NativeWin32.GetWindowThreadProcessId(hwnd, out dummyPid);
            NativeWin32.AllowSetForegroundWindow(-1);
            bool attachedFg = false, attachedTgt = false;
            try
            {
                if (fgTid != 0 && fgTid != curTid) attachedFg = NativeWin32.AttachThreadInput(curTid, fgTid, true);
                if (tgtTid != 0 && tgtTid != curTid) attachedTgt = NativeWin32.AttachThreadInput(curTid, tgtTid, true);
                NativeWin32.BringWindowToTop(hwnd);
                NativeWin32.SetForegroundWindow(hwnd);
            }
            finally
            {
                if (attachedTgt) NativeWin32.AttachThreadInput(curTid, tgtTid, false);
                if (attachedFg) NativeWin32.AttachThreadInput(curTid, fgTid, false);
            }
            Thread.Sleep(45);
        }

        private static string MapRole(ControlType ct)
        {
            if (ct == null) return "AXUnknown";
            if (ct == ControlType.Button || ct == ControlType.SplitButton) return "AXButton";
            if (ct == ControlType.Edit || ct == ControlType.Document) return "AXTextField";
            if (ct == ControlType.CheckBox) return "AXCheckBox";
            if (ct == ControlType.RadioButton) return "AXRadioButton";
            if (ct == ControlType.ComboBox) return "AXPopUpButton";
            if (ct == ControlType.MenuItem) return "AXMenuItem";
            if (ct == ControlType.MenuBar || ct == ControlType.Menu) return "AXMenuBar";
            if (ct == ControlType.Text) return "AXStaticText";
            if (ct == ControlType.TabItem) return "AXTab";
            if (ct == ControlType.Tab) return "AXTabGroup";
            if (ct == ControlType.List || ct == ControlType.DataGrid || ct == ControlType.Table) return "AXList";
            if (ct == ControlType.ListItem || ct == ControlType.DataItem || ct == ControlType.TreeItem) return "AXCell";
            if (ct == ControlType.Hyperlink) return "AXLink";
            if (ct == ControlType.Slider) return "AXSlider";
            if (ct == ControlType.ToolBar) return "AXToolbar";
            if (ct == ControlType.Window) return "AXWindow";
            if (ct == ControlType.Pane || ct == ControlType.Group || ct == ControlType.Custom) return "AXGroup";
            return "AX" + ct.ProgrammaticName.Replace("ControlType.", "");
        }

        // ── Command: windows ───────────────────────────────────────────────────
        private static Dictionary<string, object> CmdWindows(Dictionary<string, object> req)
        {
            IntPtr fg = NativeWin32.GetForegroundWindow();
            var list = new List<Dictionary<string, object>>();
            foreach (var h in EnumVisibleWindows())
            {
                list.Add(WindowToDict(h, fg));
            }
            return new Dictionary<string, object> {
                { "ok", true },
                { "count", list.Count },
                { "windows", list }
            };
        }

        // ── Command: tree (UIAutomation) ───────────────────────────────────────
        private static Dictionary<string, object> CmdTree(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };
            }

            int maxEl = Math.Max(10, Math.Min(1200, GetInt(req, "max_elements", 400)));
            int maxDepth = Math.Max(2, Math.Min(28, GetInt(req, "max_depth", 18)));
            string query = GetStr(req, "query", "").Trim().ToLowerInvariant();
            double[] roi = GetDoubleArray(req, "roi");

            var winRect = GetWinRect(hwnd);
            int winX = winRect.Left, winY = winRect.Top;
            int winW = Math.Max(1, winRect.Right - winRect.Left);
            int winH = Math.Max(1, winRect.Bottom - winRect.Top);

            AutomationElement root;
            try { root = AutomationElement.FromHandle(hwnd); }
            catch (Exception ex) { return new Dictionary<string, object> { { "ok", false }, { "error", "uia_from_handle: " + ex.Message } }; }
            if (root == null) return new Dictionary<string, object> { { "ok", false }, { "error", "uia_null_root" } };

            var snap = new CachedSnapshot {
                Hwnd = hwnd.ToInt64(),
                CreatedAt = DateTime.UtcNow,
                WinX = winX, WinY = winY, WinW = winW, WinH = winH
            };

            var elements = new List<Dictionary<string, object>>();
            var texts = new List<string>();
            var seenText = new HashSet<string>();
            var walker = TreeWalker.ControlViewWalker;
            var queue = new Queue<KeyValuePair<AutomationElement, int>>();
            queue.Enqueue(new KeyValuePair<AutomationElement, int>(root, 0));

            int visited = 0;
            int maxVisit = Math.Max(maxEl * 12, 5000);
            int idxCounter = 0;

            while (queue.Count > 0 && elements.Count < maxEl && visited < maxVisit)
            {
                var cur = queue.Dequeue();
                AutomationElement el = cur.Key;
                int depth = cur.Value;
                visited++;

                if (depth > 0)
                {
                    try
                    {
                        var curInfo = el.Current;
                        if (curInfo.IsOffscreen) goto enqueueChildren;

                        Rect br = curInfo.BoundingRectangle;
                        if (br.IsEmpty || double.IsInfinity(br.Width) || double.IsInfinity(br.Height)) goto enqueueChildren;
                        int ex = (int)Math.Round(br.Left);
                        int ey = (int)Math.Round(br.Top);
                        int ew = (int)Math.Round(br.Width);
                        int eh = (int)Math.Round(br.Height);
                        if (ew <= 0 || eh <= 0) goto enqueueChildren;

                        string name = (curInfo.Name ?? "").Trim();
                        string aid = (curInfo.AutomationId ?? "").Trim();
                        bool isPwd = curInfo.IsPassword;
                        bool enabled = curInfo.IsEnabled;
                        ControlType ct = curInfo.ControlType;
                        string role = MapRole(ct);
                        string ctName = ct != null ? ct.ProgrammaticName.Replace("ControlType.", "") : "Unknown";

                        string val = "";
                        var patterns = new List<string>();
                        object patObj;
                        if (el.TryGetCurrentPattern(InvokePattern.Pattern, out patObj)) patterns.Add("invoke");
                        if (el.TryGetCurrentPattern(TogglePattern.Pattern, out patObj))
                        {
                            patterns.Add("toggle");
                            try { val = ((TogglePattern)patObj).Current.ToggleState.ToString(); } catch { }
                        }
                        if (el.TryGetCurrentPattern(SelectionItemPattern.Pattern, out patObj)) patterns.Add("select");
                        if (el.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out patObj)) patterns.Add("expand");
                        if (el.TryGetCurrentPattern(ScrollPattern.Pattern, out patObj)) patterns.Add("scroll");
                        if (el.TryGetCurrentPattern(ValuePattern.Pattern, out patObj))
                        {
                            patterns.Add("value");
                            if (!isPwd)
                            {
                                try { val = (((ValuePattern)patObj).Current.Value ?? "").Trim(); } catch { }
                            }
                        }
                        if (isPwd) val = "";

                        bool interactive = patterns.Count > 0 || role == "AXButton" || role == "AXTextField" || role == "AXCheckBox"
                            || role == "AXRadioButton" || role == "AXPopUpButton" || role == "AXMenuItem" || role == "AXTab"
                            || role == "AXLink" || role == "AXSlider" || role == "AXCell";

                        if (!interactive && name.Length == 0 && val.Length == 0) goto enqueueChildren;

                        int lx = ex - winX;
                        int ly = ey - winY;
                        int cx = lx + ew / 2;
                        int cy = ly + eh / 2;
                        double rx = Math.Round((double)cx / winW, 4);
                        double ry = Math.Round((double)cy / winH, 4);

                        if (roi != null && roi.Length == 4)
                        {
                            if (rx < roi[0] || rx > roi[0] + roi[2] || ry < roi[1] || ry > roi[1] + roi[3])
                                goto enqueueChildren;
                        }

                        if (query.Length > 0)
                        {
                            string hay = (name + " " + val + " " + aid + " " + ctName).ToLowerInvariant();
                            if (!hay.Contains(query)) goto enqueueChildren;
                        }

                        if (name.Length > 0 && name.Length <= 240 && !seenText.Contains(name))
                        {
                            seenText.Add(name);
                            texts.Add(name);
                        }
                        if (val.Length > 0 && !isPwd && val.Length <= 240 && !seenText.Contains(val))
                        {
                            seenText.Add(val);
                            texts.Add(val);
                        }

                        int idx = ++idxCounter;
                        snap.ByIndex[idx] = new CachedElement {
                            Index = idx, Element = el, Role = role, ControlType = ctName,
                            Label = name, AutomationId = aid, IsPassword = isPwd,
                            X = ex, Y = ey, W = ew, H = eh
                        };

                        var item = new Dictionary<string, object>();
                        item["i"] = idx;
                        item["role"] = role;
                        item["control_type"] = ctName;
                        if (name.Length > 0) item["label"] = name.Length > 200 ? name.Substring(0, 200) : name;
                        if (val.Length > 0) item["value"] = val.Length > 300 ? val.Substring(0, 300) : val;
                        if (aid.Length > 0) item["automation_id"] = aid;
                        item["enabled"] = enabled;
                        if (isPwd) item["password"] = true;
                        item["cx"] = cx;
                        item["cy"] = cy;
                        item["rx"] = rx;
                        item["ry"] = ry;
                        item["frame"] = new Dictionary<string, object> { { "x", ex }, { "y", ey }, { "w", ew }, { "h", eh } };
                        item["local_frame"] = new Dictionary<string, object> { { "x", lx }, { "y", ly }, { "w", ew }, { "h", eh } };
                        if (patterns.Count > 0) item["patterns"] = patterns;
                        elements.Add(item);
                    }
                    catch { }
                }

            enqueueChildren:
                if (depth < maxDepth)
                {
                    try
                    {
                        AutomationElement child = walker.GetFirstChild(el);
                        int childCount = 0;
                        while (child != null && childCount < 160)
                        {
                            queue.Enqueue(new KeyValuePair<AutomationElement, int>(child, depth + 1));
                            childCount++;
                            try { child = walker.GetNextSibling(child); } catch { break; }
                        }
                    }
                    catch { }
                }
            }

            lock (CacheLock)
            {
                Snapshots[hwnd.ToInt64()] = snap;
            }

            var winInfo = WindowToDict(hwnd, NativeWin32.GetForegroundWindow());
            winInfo["ok"] = true;
            winInfo["backend"] = "windows_uia";
            winInfo["elements"] = elements;
            winInfo["texts"] = texts;
            winInfo["element_count"] = elements.Count;
            return winInfo;
        }

        private static CachedElement FindCachedElement(long hwnd, int idx)
        {
            lock (CacheLock)
            {
                CachedSnapshot snap;
                if (Snapshots.TryGetValue(hwnd, out snap) && snap.ByIndex.ContainsKey(idx))
                    return snap.ByIndex[idx];
            }
            return null;
        }

        // ── SendInput Primitives (Virtual-Desktop Absolute DPI-Exact) ──────────
        private static void MoveMouseAbsolute(int screenX, int screenY)
        {
            int vx = NativeWin32.GetSystemMetrics(NativeWin32.SM_XVIRTUALSCREEN);
            int vy = NativeWin32.GetSystemMetrics(NativeWin32.SM_YVIRTUALSCREEN);
            int vw = Math.Max(1, NativeWin32.GetSystemMetrics(NativeWin32.SM_CXVIRTUALSCREEN));
            int vh = Math.Max(1, NativeWin32.GetSystemMetrics(NativeWin32.SM_CYVIRTUALSCREEN));
            int nx = (int)Math.Round(((double)(screenX - vx) * 65535.0) / Math.Max(1, vw - 1));
            int ny = (int)Math.Round(((double)(screenY - vy) * 65535.0) / Math.Max(1, vh - 1));
            var inp = new NativeWin32.INPUT[1];
            inp[0].type = NativeWin32.INPUT_MOUSE;
            inp[0].U.mi.dx = Math.Max(0, Math.Min(65535, nx));
            inp[0].U.mi.dy = Math.Max(0, Math.Min(65535, ny));
            inp[0].U.mi.dwFlags = NativeWin32.MOUSEEVENTF_MOVE | NativeWin32.MOUSEEVENTF_ABSOLUTE | NativeWin32.MOUSEEVENTF_VIRTUALDESK;
            NativeWin32.SendInput(1, inp, Marshal.SizeOf(typeof(NativeWin32.INPUT)));
        }

        private static void SendMouseFlag(uint flags, uint mouseData)
        {
            var inp = new NativeWin32.INPUT[1];
            inp[0].type = NativeWin32.INPUT_MOUSE;
            inp[0].U.mi.dwFlags = flags;
            inp[0].U.mi.mouseData = mouseData;
            NativeWin32.SendInput(1, inp, Marshal.SizeOf(typeof(NativeWin32.INPUT)));
        }

        private static void SendVk(ushort vk, bool keyUp)
        {
            var inp = new NativeWin32.INPUT[1];
            inp[0].type = NativeWin32.INPUT_KEYBOARD;
            inp[0].U.ki.wVk = vk;
            uint flags = keyUp ? NativeWin32.KEYEVENTF_KEYUP : 0;
            if (ExtendedVks.Contains(vk)) flags |= NativeWin32.KEYEVENTF_EXTENDEDKEY;
            inp[0].U.ki.dwFlags = flags;
            NativeWin32.SendInput(1, inp, Marshal.SizeOf(typeof(NativeWin32.INPUT)));
        }

        private static void SendUnicodeText(string text)
        {
            if (string.IsNullOrEmpty(text)) return;
            for (int i = 0; i < text.Length; i++)
            {
                char ch = text[i];
                if (ch == '\r') continue;
                if (ch == '\n') { SendVk(0x0D, false); SendVk(0x0D, true); continue; }
                if (ch == '\t') { SendVk(0x09, false); SendVk(0x09, true); continue; }
                var pair = new NativeWin32.INPUT[2];
                pair[0].type = NativeWin32.INPUT_KEYBOARD;
                pair[0].U.ki.wScan = ch;
                pair[0].U.ki.dwFlags = NativeWin32.KEYEVENTF_UNICODE;
                pair[1].type = NativeWin32.INPUT_KEYBOARD;
                pair[1].U.ki.wScan = ch;
                pair[1].U.ki.dwFlags = NativeWin32.KEYEVENTF_UNICODE | NativeWin32.KEYEVENTF_KEYUP;
                NativeWin32.SendInput(2, pair, Marshal.SizeOf(typeof(NativeWin32.INPUT)));
                if ((i & 15) == 15) Thread.Sleep(4);
            }
        }

        private static List<ushort> ParseModifiers(List<string> mods)
        {
            var vks = new List<ushort>();
            foreach (var m in mods)
            {
                ushort vk;
                if (VkMap.TryGetValue(m.Trim(), out vk) && !vks.Contains(vk)) vks.Add(vk);
            }
            return vks;
        }

        // ── Command: click ─────────────────────────────────────────────────────
        private static Dictionary<string, object> CmdClick(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };

            int elIdx = GetInt(req, "element_index", 0);
            string button = GetStr(req, "button", "left").ToLowerInvariant();
            bool dbl = GetBool(req, "double", false);
            bool hover = GetBool(req, "hover", false);
            int holdMs = Math.Max(0, Math.Min(5000, GetInt(req, "hold_ms", 0)));
            var mods = ParseModifiers(GetStrList(req, "modifiers"));
            bool bgFirst = GetBool(req, "background_first", true);

            CachedElement cached = elIdx > 0 ? FindCachedElement(hwnd.ToInt64(), elIdx) : null;

            // 1. Pure Background UIA Pattern Invoke (0 mouse hijack!) for simple left-click on UIA element
            if (cached != null && cached.Element != null && bgFirst && button == "left" && !dbl && !hover && holdMs == 0 && mods.Count == 0)
            {
                try
                {
                    object pat;
                    if (cached.Element.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
                    {
                        ((InvokePattern)pat).Invoke();
                        return new Dictionary<string, object> {
                            { "ok", true }, { "via", "uia_invoke" }, { "window_id", hwnd.ToInt64() },
                            { "clicked", elIdx }, { "label", cached.Label }
                        };
                    }
                    if (cached.Element.TryGetCurrentPattern(TogglePattern.Pattern, out pat))
                    {
                        ((TogglePattern)pat).Toggle();
                        return new Dictionary<string, object> {
                            { "ok", true }, { "via", "uia_toggle" }, { "window_id", hwnd.ToInt64() },
                            { "clicked", elIdx }, { "label", cached.Label }
                        };
                    }
                    if (cached.Element.TryGetCurrentPattern(SelectionItemPattern.Pattern, out pat))
                    {
                        ((SelectionItemPattern)pat).Select();
                        return new Dictionary<string, object> {
                            { "ok", true }, { "via", "uia_select" }, { "window_id", hwnd.ToInt64() },
                            { "clicked", elIdx }, { "label", cached.Label }
                        };
                    }
                }
                catch { /* fall through cleanly to SendInput */ }
            }

            // 2. Resolve screen coordinates (from cached element, local x/y, or normalized rx/ry)
            var wr = GetWinRect(hwnd);
            int winW = Math.Max(1, wr.Right - wr.Left);
            int winH = Math.Max(1, wr.Bottom - wr.Top);
            int sx, sy;

            if (cached != null && cached.W > 0 && cached.H > 0)
            {
                sx = cached.X + cached.W / 2;
                sy = cached.Y + cached.H / 2;
            }
            else if (req.ContainsKey("rx") && req.ContainsKey("ry"))
            {
                double rx = Math.Max(0.0, Math.Min(1.0, GetDouble(req, "rx", 0.5)));
                double ry = Math.Max(0.0, Math.Min(1.0, GetDouble(req, "ry", 0.5)));
                sx = wr.Left + (int)Math.Round(rx * winW);
                sy = wr.Top + (int)Math.Round(ry * winH);
            }
            else if (req.ContainsKey("x") && req.ContainsKey("y"))
            {
                bool isScreen = GetBool(req, "screen", false);
                int x = GetInt(req, "x", 0);
                int y = GetInt(req, "y", 0);
                sx = isScreen ? x : (wr.Left + x);
                sy = isScreen ? y : (wr.Top + y);
            }
            else
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "click requires element_index, x/y, or rx/ry" } };
            }

            lock (InputLock)
            {
                BringWindowForward(hwnd);
                MoveMouseAbsolute(sx, sy);
                Thread.Sleep(15);
                if (!hover)
                {
                    foreach (var vk in mods) SendVk(vk, false);
                    uint downF = button == "right" ? NativeWin32.MOUSEEVENTF_RIGHTDOWN : NativeWin32.MOUSEEVENTF_LEFTDOWN;
                    uint upF = button == "right" ? NativeWin32.MOUSEEVENTF_RIGHTUP : NativeWin32.MOUSEEVENTF_LEFTUP;
                    int clicks = dbl ? 2 : 1;
                    for (int c = 0; c < clicks; c++)
                    {
                        SendMouseFlag(downF, 0);
                        if (holdMs > 0) Thread.Sleep(holdMs);
                        else Thread.Sleep(12);
                        SendMouseFlag(upF, 0);
                        if (c + 1 < clicks) Thread.Sleep(55);
                    }
                    for (int i = mods.Count - 1; i >= 0; i--) SendVk(mods[i], true);
                }
            }

            return new Dictionary<string, object> {
                { "ok", true },
                { "via", hover ? "win32_hover" : "win32_sendinput" },
                { "window_id", hwnd.ToInt64() },
                { "screen_xy", new int[] { sx, sy } },
                { "local_xy", new int[] { sx - wr.Left, sy - wr.Top } },
                { "button", button },
                { "double", dbl }
            };
        }

        // ── Command: type (100% Vietnamese Unicode + Native IsPassword Guard) ──
        private static Dictionary<string, object> CmdType(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };

            string text = GetStr(req, "text", "");
            int elIdx = GetInt(req, "element_index", 0);
            bool replace = GetBool(req, "replace", false);
            bool pressEnter = GetBool(req, "press_enter", false);
            CachedElement cached = elIdx > 0 ? FindCachedElement(hwnd.ToInt64(), elIdx) : null;

            // HARD SECURITY BOUNDARY: Never type into a Windows password field (checks both UIA IsPassword AND label/AutomationId)!
            bool looksLikePassword = false;
            if (cached != null)
            {
                string meta = ((cached.Label ?? "") + " " + (cached.AutomationId ?? "")).ToLowerInvariant();
                if (cached.IsPassword || meta.Contains("password") || meta.Contains("mật khẩu") || meta.Contains("mat khau") || meta.Contains("passcode"))
                    looksLikePassword = true;
            }
            if (looksLikePassword)
            {
                return new Dictionary<string, object> {
                    { "ok", false }, { "blocked", true }, { "secret_field", true },
                    { "error", "Blocked: target control is a Windows password field (IsPassword/label guard)." }
                };
            }
            if (cached != null && cached.Element != null)
            {
                try
                {
                    if (cached.Element.Current.IsPassword)
                        return new Dictionary<string, object> {
                            { "ok", false }, { "blocked", true }, { "secret_field", true },
                            { "error", "Blocked: target control is a Windows password field (IsPassword=true)." }
                        };
                }
                catch { }
            }

            // 1. Background ValuePattern when replacing or setting a clean UIA edit control (0 mouse/keyboard steal!)
            if (cached != null && cached.Element != null && !pressEnter)
            {
                try
                {
                    object pat;
                    if (cached.Element.TryGetCurrentPattern(ValuePattern.Pattern, out pat))
                    {
                        var vp = (ValuePattern)pat;
                        if (!vp.Current.IsReadOnly)
                        {
                            string finalVal = replace ? text : ((vp.Current.Value ?? "") + text);
                            vp.SetValue(finalVal);
                            return new Dictionary<string, object> {
                                { "ok", true }, { "via", "uia_value_pattern" },
                                { "window_id", hwnd.ToInt64() }, { "typed_chars", text.Length }
                            };
                        }
                    }
                }
                catch { /* fall through cleanly to SendInput Unicode */ }
            }

            // 2. Focus target element / window + Win32 SendInput KEYEVENTF_UNICODE (100% Vietnamese Unicode!)
            lock (InputLock)
            {
                BringWindowForward(hwnd);
                if (cached != null)
                {
                    try { cached.Element.SetFocus(); Thread.Sleep(25); }
                    catch
                    {
                        if (cached.W > 0 && cached.H > 0)
                        {
                            MoveMouseAbsolute(cached.X + cached.W / 2, cached.Y + cached.H / 2);
                            Thread.Sleep(15);
                            SendMouseFlag(NativeWin32.MOUSEEVENTF_LEFTDOWN, 0);
                            Thread.Sleep(12);
                            SendMouseFlag(NativeWin32.MOUSEEVENTF_LEFTUP, 0);
                            Thread.Sleep(35);
                        }
                    }
                }

                // Re-check currently focused AutomationElement for IsPassword before sending ANY keystroke!
                try
                {
                    var focused = AutomationElement.FocusedElement;
                    if (focused != null && focused.Current.IsPassword)
                    {
                        return new Dictionary<string, object> {
                            { "ok", false }, { "blocked", true }, { "secret_field", true },
                            { "error", "Blocked: focused Windows control is a password field (IsPassword=true)." }
                        };
                    }
                }
                catch { }

                if (replace)
                {
                    SendVk(0x11, false); SendVk(0x41, false); SendVk(0x41, true); SendVk(0x11, true); // Ctrl+A
                    Thread.Sleep(20);
                    SendVk(0x08, false); SendVk(0x08, true); // BackSpace
                    Thread.Sleep(20);
                }
                SendUnicodeText(text);
                if (pressEnter)
                {
                    Thread.Sleep(20);
                    SendVk(0x0D, false); SendVk(0x0D, true);
                }
            }

            return new Dictionary<string, object> {
                { "ok", true },
                { "via", "win32_sendinput_unicode" },
                { "window_id", hwnd.ToInt64() },
                { "typed_chars", text.Length },
                { "press_enter", pressEnter }
            };
        }

        // ── Command: key ───────────────────────────────────────────────────────
        private static Dictionary<string, object> CmdKey(Dictionary<string, object> req)
        {
            bool isGlobal = GetBool(req, "global", false);
            IntPtr hwnd = isGlobal ? IntPtr.Zero : ResolveTargetWindow(req);
            var rawKeys = GetStrList(req, "keys");
            if (rawKeys.Count == 1 && rawKeys[0].Contains("+"))
            {
                rawKeys = new List<string>(rawKeys[0].Split('+'));
            }
            if (rawKeys.Count == 0)
                return new Dictionary<string, object> { { "ok", false }, { "error", "keys required" } };

            int times = Math.Max(1, Math.Min(30, GetInt(req, "times", 1)));
            var modSet = new HashSet<string>(StringComparer.OrdinalIgnoreCase) { "ctrl", "control", "alt", "option", "opt", "shift", "win", "lwin", "rwin", "cmd", "command", "meta", "super" };
            var mods = new List<ushort>();
            ushort mainVk = 0;

            foreach (var k in rawKeys)
            {
                string tok = k.Trim();
                if (tok.Length == 0) continue;
                ushort vk;
                if (!VkMap.TryGetValue(tok, out vk))
                    return new Dictionary<string, object> { { "ok", false }, { "error", "unknown_key:" + tok } };
                if (modSet.Contains(tok)) { if (!mods.Contains(vk)) mods.Add(vk); }
                else mainVk = vk;
            }
            if (mainVk == 0 && mods.Count > 0)
            {
                mainVk = mods[mods.Count - 1];
                mods.RemoveAt(mods.Count - 1);
            }

            lock (InputLock)
            {
                if (!isGlobal && hwnd != IntPtr.Zero) BringWindowForward(hwnd);
                for (int t = 0; t < times; t++)
                {
                    foreach (var m in mods) SendVk(m, false);
                    if (mainVk != 0) { SendVk(mainVk, false); Thread.Sleep(15); SendVk(mainVk, true); }
                    for (int i = mods.Count - 1; i >= 0; i--) SendVk(mods[i], true);
                    if (t + 1 < times) Thread.Sleep(35);
                }
            }

            return new Dictionary<string, object> {
                { "ok", true }, { "via", "win32_key" }, { "keys", rawKeys }, { "times", times }
            };
        }

        // ── Command: menu ──────────────────────────────────────────────────────
        private static Dictionary<string, object> CmdMenu(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };
            var path = GetStrList(req, "path");
            if (path.Count == 0)
                return new Dictionary<string, object> { { "ok", false }, { "error", "menu path required" } };

            BringWindowForward(hwnd);
            var root = AutomationElement.FromHandle(hwnd);
            if (root == null) return new Dictionary<string, object> { { "ok", false }, { "error", "uia_null_root" } };

            AutomationElement curScope = root;
            for (int step = 0; step < path.Count; step++)
            {
                string want = path[step].Trim().ToLowerInvariant();
                var cond = new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.MenuItem);
                var items = curScope.FindAll(TreeScope.Descendants, cond);
                AutomationElement hit = null;
                foreach (AutomationElement it in items)
                {
                    string nm = "";
                    try { nm = (it.Current.Name ?? "").Replace("&", "").Trim().ToLowerInvariant(); } catch { }
                    if (nm == want || nm.StartsWith(want + " ") || nm.Contains(want))
                    {
                        hit = it;
                        if (nm == want) break;
                    }
                }
                if (hit == null && step > 0)
                {
                    // Pop-up submenus in Win32 are often top-level desktop children!
                    items = AutomationElement.RootElement.FindAll(TreeScope.Children, new PropertyCondition(AutomationElement.ControlTypeProperty, ControlType.Menu));
                    foreach (AutomationElement m in items)
                    {
                        var subItems = m.FindAll(TreeScope.Descendants, cond);
                        foreach (AutomationElement it in subItems)
                        {
                            string nm = "";
                            try { nm = (it.Current.Name ?? "").Replace("&", "").Trim().ToLowerInvariant(); } catch { }
                            if (nm == want || nm.Contains(want)) { hit = it; break; }
                        }
                        if (hit != null) break;
                    }
                }
                if (hit == null)
                    return new Dictionary<string, object> { { "ok", false }, { "error", "menu_item_not_found:" + path[step] } };

                object pat;
                bool isLast = (step == path.Count - 1);
                if (!isLast && hit.TryGetCurrentPattern(ExpandCollapsePattern.Pattern, out pat))
                {
                    ((ExpandCollapsePattern)pat).Expand();
                    Thread.Sleep(160);
                    curScope = hit;
                }
                else if (hit.TryGetCurrentPattern(InvokePattern.Pattern, out pat))
                {
                    ((InvokePattern)pat).Invoke();
                    if (!isLast) { Thread.Sleep(160); curScope = hit; }
                }
                else
                {
                    Rect r = hit.Current.BoundingRectangle;
                    if (!r.IsEmpty)
                    {
                        lock (InputLock)
                        {
                            MoveMouseAbsolute((int)(r.Left + r.Width / 2), (int)(r.Top + r.Height / 2));
                            SendMouseFlag(NativeWin32.MOUSEEVENTF_LEFTDOWN, 0);
                            Thread.Sleep(15);
                            SendMouseFlag(NativeWin32.MOUSEEVENTF_LEFTUP, 0);
                        }
                        if (!isLast) Thread.Sleep(180);
                    }
                }
            }
            return new Dictionary<string, object> { { "ok", true }, { "via", "uia_menu" }, { "path", path } };
        }

        // ── Command: scroll ────────────────────────────────────────────────────
        private static Dictionary<string, object> CmdScroll(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };

            string dir = GetStr(req, "direction", "down").ToLowerInvariant();
            int amount = Math.Max(1, Math.Min(40, GetInt(req, "amount", 5)));
            double rx = Math.Max(0.05, Math.Min(0.95, GetDouble(req, "rx", 0.5)));
            double ry = Math.Max(0.05, Math.Min(0.95, GetDouble(req, "ry", 0.5)));

            var wr = GetWinRect(hwnd);
            int sx = wr.Left + (int)Math.Round(rx * Math.Max(1, wr.Right - wr.Left));
            int sy = wr.Top + (int)Math.Round(ry * Math.Max(1, wr.Bottom - wr.Top));

            uint flag = (dir == "left" || dir == "right") ? NativeWin32.MOUSEEVENTF_HWHEEL : NativeWin32.MOUSEEVENTF_WHEEL;
            int delta = (dir == "up" || dir == "right") ? 120 : -120;

            lock (InputLock)
            {
                BringWindowForward(hwnd);
                MoveMouseAbsolute(sx, sy);
                Thread.Sleep(15);
                for (int i = 0; i < amount; i++)
                {
                    SendMouseFlag(flag, unchecked((uint)delta));
                    Thread.Sleep(18);
                }
            }
            return new Dictionary<string, object> { { "ok", true }, { "via", "win32_wheel" }, { "direction", dir }, { "amount", amount } };
        }

        // ── Command: drag ──────────────────────────────────────────────────────
        private static Dictionary<string, object> CmdDrag(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };

            var wr = GetWinRect(hwnd);
            int winW = Math.Max(1, wr.Right - wr.Left);
            int winH = Math.Max(1, wr.Bottom - wr.Top);

            int x1, y1, x2, y2;
            if (req.ContainsKey("rx1") && req.ContainsKey("ry1") && req.ContainsKey("rx2") && req.ContainsKey("ry2"))
            {
                x1 = wr.Left + (int)Math.Round(GetDouble(req, "rx1", 0.2) * winW);
                y1 = wr.Top + (int)Math.Round(GetDouble(req, "ry1", 0.5) * winH);
                x2 = wr.Left + (int)Math.Round(GetDouble(req, "rx2", 0.8) * winW);
                y2 = wr.Top + (int)Math.Round(GetDouble(req, "ry2", 0.5) * winH);
            }
            else
            {
                x1 = wr.Left + GetInt(req, "x1", 50);
                y1 = wr.Top + GetInt(req, "y1", 50);
                x2 = wr.Left + GetInt(req, "x2", 200);
                y2 = wr.Top + GetInt(req, "y2", 200);
            }

            int steps = Math.Max(4, Math.Min(40, GetInt(req, "steps", 12)));
            int durMs = Math.Max(40, Math.Min(3000, GetInt(req, "duration_ms", 240)));
            int stepMs = Math.Max(5, durMs / steps);
            var mods = ParseModifiers(GetStrList(req, "modifiers"));

            lock (InputLock)
            {
                BringWindowForward(hwnd);
                foreach (var m in mods) SendVk(m, false);
                MoveMouseAbsolute(x1, y1);
                Thread.Sleep(20);
                SendMouseFlag(NativeWin32.MOUSEEVENTF_LEFTDOWN, 0);
                Thread.Sleep(20);
                for (int i = 1; i <= steps; i++)
                {
                    double t = (double)i / steps;
                    MoveMouseAbsolute((int)Math.Round(x1 + (x2 - x1) * t), (int)Math.Round(y1 + (y2 - y1) * t));
                    Thread.Sleep(stepMs);
                }
                SendMouseFlag(NativeWin32.MOUSEEVENTF_LEFTUP, 0);
                for (int i = mods.Count - 1; i >= 0; i--) SendVk(mods[i], true);
            }
            return new Dictionary<string, object> {
                { "ok", true }, { "via", "win32_drag" },
                { "from", new int[] { x1, y1 } }, { "to", new int[] { x2, y2 } }
            };
        }

        // ── Command: capture (Background PrintWindow + BitBlt fallback) ────────
        private static bool IsMostlyBlack(Bitmap bmp)
        {
            int sx = Math.Max(1, bmp.Width / 8);
            int sy = Math.Max(1, bmp.Height / 8);
            int nonZero = 0;
            for (int y = sy / 2; y < bmp.Height; y += sy)
            {
                for (int x = sx / 2; x < bmp.Width; x += sx)
                {
                    Color c = bmp.GetPixel(x, y);
                    if (c.R > 4 || c.G > 4 || c.B > 4) nonZero++;
                }
            }
            return nonZero < 2;
        }

        private static ImageCodecInfo GetJpegEncoder()
        {
            foreach (var c in ImageCodecInfo.GetImageEncoders())
                if (c.FormatID == ImageFormat.Jpeg.Guid) return c;
            return null;
        }

        private static Dictionary<string, object> CmdCapture(Dictionary<string, object> req)
        {
            bool fullScreen = GetBool(req, "full_screen", false);
            int maxDim = Math.Max(200, Math.Min(3840, GetInt(req, "max_dim", 1280)));
            long quality = Math.Max(30, Math.Min(98, GetInt(req, "quality", 78)));
            bool retB64 = GetBool(req, "return_b64", true);
            string outPath = GetStr(req, "out_path", "").Trim();

            IntPtr hwnd = fullScreen ? IntPtr.Zero : ResolveTargetWindow(req);
            Bitmap raw = null;
            string method = "bitblt_screen";
            int capX = 0, capY = 0;

            try
            {
                if (!fullScreen && hwnd != IntPtr.Zero && NativeWin32.IsWindow(hwnd) && !NativeWin32.IsIconic(hwnd))
                {
                    var wr = GetWinRect(hwnd);
                    int w = Math.Max(1, wr.Right - wr.Left);
                    int h = Math.Max(1, wr.Bottom - wr.Top);
                    capX = wr.Left; capY = wr.Top;

                    // Try PrintWindow(PW_RENDERFULLCONTENT) first — captures even occluded background windows!
                    var pwBmp = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                    bool pwOk = false;
                    using (var g = Graphics.FromImage(pwBmp))
                    {
                        IntPtr hdc = g.GetHdc();
                        try { pwOk = NativeWin32.PrintWindow(hwnd, hdc, NativeWin32.PW_RENDERFULLCONTENT); }
                        finally { g.ReleaseHdc(hdc); }
                    }
                    if (pwOk && !IsMostlyBlack(pwBmp))
                    {
                        raw = pwBmp;
                        method = "printwindow_bg";
                    }
                    else
                    {
                        pwBmp.Dispose();
                        raw = new Bitmap(w, h, PixelFormat.Format32bppArgb);
                        using (var g = Graphics.FromImage(raw))
                        {
                            g.CopyFromScreen(wr.Left, wr.Top, 0, 0, new System.Drawing.Size(w, h), CopyPixelOperation.SourceCopy);
                        }
                        method = "bitblt_window";
                    }
                }
                else
                {
                    int vx = NativeWin32.GetSystemMetrics(NativeWin32.SM_XVIRTUALSCREEN);
                    int vy = NativeWin32.GetSystemMetrics(NativeWin32.SM_YVIRTUALSCREEN);
                    int vw = Math.Max(1, NativeWin32.GetSystemMetrics(NativeWin32.SM_CXVIRTUALSCREEN));
                    int vh = Math.Max(1, NativeWin32.GetSystemMetrics(NativeWin32.SM_CYVIRTUALSCREEN));
                    capX = vx; capY = vy;
                    raw = new Bitmap(vw, vh, PixelFormat.Format32bppArgb);
                    using (var g = Graphics.FromImage(raw))
                    {
                        g.CopyFromScreen(vx, vy, 0, 0, new System.Drawing.Size(vw, vh), CopyPixelOperation.SourceCopy);
                    }
                    method = "bitblt_screen";
                }

                int origW = raw.Width, origH = raw.Height;
                Bitmap finalBmp = raw;
                if (Math.Max(origW, origH) > maxDim)
                {
                    double scale = (double)maxDim / Math.Max(origW, origH);
                    int nw = Math.Max(1, (int)Math.Round(origW * scale));
                    int nh = Math.Max(1, (int)Math.Round(origH * scale));
                    var resized = new Bitmap(nw, nh, PixelFormat.Format24bppRgb);
                    using (var g = Graphics.FromImage(resized))
                    {
                        g.InterpolationMode = InterpolationMode.HighQualityBicubic;
                        g.DrawImage(raw, 0, 0, nw, nh);
                    }
                    finalBmp = resized;
                }

                byte[] bytes;
                using (var ms = new MemoryStream())
                {
                    var enc = GetJpegEncoder();
                    if (enc != null)
                    {
                        var ep = new EncoderParameters(1);
                        ep.Param[0] = new EncoderParameter(System.Drawing.Imaging.Encoder.Quality, quality);
                        finalBmp.Save(ms, enc, ep);
                    }
                    else
                    {
                        finalBmp.Save(ms, ImageFormat.Jpeg);
                    }
                    bytes = ms.ToArray();
                }

                if (outPath.Length > 0)
                {
                    string dir = Path.GetDirectoryName(outPath);
                    if (!string.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
                    File.WriteAllBytes(outPath, bytes);
                }

                var res = new Dictionary<string, object> {
                    { "ok", true },
                    { "via", method },
                    { "window_id", hwnd.ToInt64() },
                    { "orig_width", origW },
                    { "orig_height", origH },
                    { "width", finalBmp.Width },
                    { "height", finalBmp.Height },
                    { "frame", new Dictionary<string, object> { { "x", capX }, { "y", capY }, { "w", origW }, { "h", origH } } },
                    { "bytes", bytes.Length },
                    { "mime", "image/jpeg" }
                };
                if (outPath.Length > 0) res["path"] = outPath;
                if (retB64) res["image_base64"] = Convert.ToBase64String(bytes);

                if (finalBmp != raw) finalBmp.Dispose();
                return res;
            }
            finally
            {
                if (raw != null) raw.Dispose();
            }
        }

        // ── Command: launch ────────────────────────────────────────────────────
        private static Dictionary<string, object> CmdLaunch(Dictionary<string, object> req)
        {
            string target = GetStr(req, "target", "").Trim();
            if (target.Length == 0) target = GetStr(req, "app", "").Trim();
            if (target.Length == 0) return new Dictionary<string, object> { { "ok", false }, { "error", "target required" } };
            string arguments = GetStr(req, "args", "");
            int waitMs = Math.Max(0, Math.Min(8000, GetInt(req, "wait_ms", 600)));

            var psi = new ProcessStartInfo();
            psi.FileName = target;
            if (arguments.Length > 0) psi.Arguments = arguments;
            psi.UseShellExecute = true;
            var p = Process.Start(psi);
            if (waitMs > 0) Thread.Sleep(waitMs);

            var res = new Dictionary<string, object> {
                { "ok", true },
                { "via", "win32_shell_execute" },
                { "launched", target }
            };
            if (p != null)
            {
                try { res["pid"] = p.Id; } catch { }
                try { if (p.MainWindowHandle != IntPtr.Zero) res["window_id"] = p.MainWindowHandle.ToInt64(); } catch { }
            }
            return res;
        }

        // ── Command: window_control ────────────────────────────────────────────
        private static Dictionary<string, object> CmdWindowControl(Dictionary<string, object> req)
        {
            IntPtr hwnd = ResolveTargetWindow(req);
            if (hwnd == IntPtr.Zero || !NativeWin32.IsWindow(hwnd))
                return new Dictionary<string, object> { { "ok", false }, { "error", "window_not_found" } };

            string op = GetStr(req, "op", "focus").ToLowerInvariant();
            if (op == "focus" || op == "activate") BringWindowForward(hwnd);
            else if (op == "minimize") NativeWin32.ShowWindow(hwnd, NativeWin32.SW_MINIMIZE);
            else if (op == "maximize") NativeWin32.ShowWindow(hwnd, NativeWin32.SW_SHOWMAXIMIZED);
            else if (op == "restore") NativeWin32.ShowWindow(hwnd, NativeWin32.SW_RESTORE);
            else if (op == "close") NativeWin32.PostMessage(hwnd, NativeWin32.WM_CLOSE, IntPtr.Zero, IntPtr.Zero);
            else if (op == "move" || op == "resize")
            {
                var cur = GetWinRect(hwnd);
                int x = GetInt(req, "x", cur.Left);
                int y = GetInt(req, "y", cur.Top);
                int w = GetInt(req, "w", Math.Max(100, cur.Right - cur.Left));
                int h = GetInt(req, "h", Math.Max(100, cur.Bottom - cur.Top));
                NativeWin32.SetWindowPos(hwnd, IntPtr.Zero, x, y, w, h, 0x0004 /* SWP_NOZORDER */);
            }
            else
            {
                return new Dictionary<string, object> { { "ok", false }, { "error", "unsupported_op:" + op } };
            }
            Thread.Sleep(60);
            var outDict = WindowToDict(hwnd, NativeWin32.GetForegroundWindow());
            outDict["ok"] = true;
            outDict["op"] = op;
            return outDict;
        }
    }
}
