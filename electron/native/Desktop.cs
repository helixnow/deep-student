// Windows desktop helper. One JSON line on stdin, one response on stdout.
// Kept compatible with the .NET Framework compiler included with Windows.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Drawing.Drawing2D;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Automation;
using System.Windows.Forms;
using System.Web.Script.Serialization;
using Obj = System.Collections.Generic.Dictionary<string, object>;

internal static class Desktop
{
    private sealed class Problem : Exception { public Problem(string message) : base(message) {} }
    private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 12 * 1024 * 1024 };
    private static volatile bool cancelled;
    private static int owner;
    private static readonly int sessionId = Process.GetCurrentProcess().SessionId;
    private static bool watching;
    private static uint initialInput;
    private static uint injectedInput;
    private static readonly IntPtr DpiPerMonitorV2 = new IntPtr(-4);
    [StructLayout(LayoutKind.Sequential)] private struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] private struct LastInput { public uint Size, Time; }
    [StructLayout(LayoutKind.Sequential)] private struct Mouse {
        public int X, Y; public uint Data, Flags, Time; public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Keyboard {
        public ushort Key, Scan; public uint Flags, Time; public UIntPtr Extra;
    }
    [StructLayout(LayoutKind.Explicit)] private struct Payload {
        [FieldOffset(0)] public Mouse Mouse;
        [FieldOffset(0)] public Keyboard Key;
    }
    [StructLayout(LayoutKind.Sequential)] private struct Input { public uint Type; public Payload Data; }
    private delegate bool WindowCallback(IntPtr handle, IntPtr arg);
    [DllImport("user32.dll")] private static extern bool SetProcessDpiAwarenessContext(IntPtr mode);
    [DllImport("user32.dll")] private static extern bool EnumWindows(WindowCallback callback, IntPtr arg);
    [DllImport("user32.dll")] private static extern bool IsWindowVisible(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool IsIconic(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern bool GetWindowRect(IntPtr hwnd, out Rect bounds);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, StringBuilder text, int size);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out int pid);
    [DllImport("user32.dll")] private static extern IntPtr GetShellWindow();
    [DllImport("user32.dll")] private static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] private static extern bool SetForegroundWindow(IntPtr hwnd);
    [DllImport("user32.dll")] private static extern IntPtr WindowFromPoint(Point point);
    [DllImport("user32.dll")] private static extern IntPtr GetAncestor(IntPtr hwnd, uint mode);
    [DllImport("user32.dll")] private static extern bool PrintWindow(IntPtr hwnd, IntPtr device, uint flags);
    [DllImport("user32.dll")] private static extern IntPtr OpenInputDesktop(uint flags, bool inherit, uint access);
    [DllImport("user32.dll")] private static extern bool CloseDesktop(IntPtr desktop);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern bool GetUserObjectInformation(
        IntPtr handle, int index, StringBuilder name, int length, out int needed);
    [DllImport("user32.dll")] private static extern bool GetLastInputInfo(ref LastInput info);
    [DllImport("user32.dll")] private static extern short GetAsyncKeyState(int key);
    [DllImport("user32.dll")] private static extern int GetSystemMetrics(int index);
    [DllImport("user32.dll")] private static extern uint SendInput(uint count, Input[] inputs, int size);
    [DllImport("dwmapi.dll")] private static extern int DwmGetWindowAttribute(IntPtr hwnd, int attribute, out int value, int size);

    private static bool Locked() {
        // The caller must have access to the input desktop. Never switch to a secure desktop.
        IntPtr input = OpenInputDesktop(0, false, 0x0001);
        if (input == IntPtr.Zero) return true;
        try {
            int needed;
            var name = new StringBuilder(256);
            return !GetUserObjectInformation(input, 2, name, name.Capacity*2, out needed)
                || !String.Equals(name.ToString(), "Default", StringComparison.OrdinalIgnoreCase);
        }
        finally { CloseDesktop(input); }
    }

    private static int Number(Obj obj, string key) {
        object v;
        if (!obj.TryGetValue(key, out v) || !(v is int)) throw new Problem("invalid_argument");
        return (int)v;
    }
    private static string Str(Obj obj, string key) {
        object v;
        if (!obj.TryGetValue(key, out v) || !(v is string)) throw new Problem("invalid_argument");
        return (string)v;
    }
    private static string Short(string s) {
        if (String.IsNullOrEmpty(s)) return "";
        if (s.Length <= 240) return s;
        return s.Substring(0, Char.IsHighSurrogate(s[239]) ? 239 : 240);
    }
    private static void Check() {
        if (cancelled) throw new Problem("cancelled");
        if (watching) {
            uint current = LastEvent();
            if (current != initialInput && current != injectedInput) throw new Problem("user_active");
        }
    }
    private static uint LastEvent() {
        LastInput last = new LastInput { Size = (uint)Marshal.SizeOf(typeof(LastInput)) };
        if (!GetLastInputInfo(ref last)) throw new Problem("input_failed");
        return last.Time;
    }

    private sealed class Target {
        public IntPtr Handle;
        public string Id, App, Title;
        public int Pid;
        public Rectangle Frame;
        public Obj Info() {
            return new Obj { {"id",Id}, {"title",Title}, {"app",App}, {"width",Frame.Width}, {"height",Frame.Height} };
        }
        public static Target Read(IntPtr hwnd) {
            Rect rect;
            int pid, cloaked;
            if (hwnd == IntPtr.Zero || hwnd == GetShellWindow() || !IsWindowVisible(hwnd) || IsIconic(hwnd) ||
                !GetWindowRect(hwnd, out rect) || rect.Right <= rect.Left || rect.Bottom <= rect.Top ||
                (DwmGetWindowAttribute(hwnd, 14, out cloaked, sizeof(int)) == 0 && cloaked != 0) ||
                GetWindowThreadProcessId(hwnd, out pid) == 0 || pid == owner || pid == 0) return null;
            var title = new StringBuilder(1024);
            if (GetWindowText(hwnd, title, title.Capacity) == 0) return null;
            try {
                using (var app = Process.GetProcessById(pid)) {
                    if (app.SessionId != sessionId) return null;
                    var id = pid + "-" + app.StartTime.ToUniversalTime().Ticks + "-" + hwnd.ToInt64();
                    return new Target { Id = id, Pid = pid, Handle = hwnd, App = app.ProcessName, Title = title.ToString(),
                        Frame = Rectangle.FromLTRB(rect.Left, rect.Top, rect.Right, rect.Bottom) };
                }
            } catch (ArgumentException) { return null; }
              catch (InvalidOperationException) { return null; }
              catch (System.ComponentModel.Win32Exception) { return null; }
        }

        public static List<Target> All() {
            if (Locked()) throw new Problem("locked");
            var list = new List<Target>();
            EnumWindows(delegate(IntPtr hwnd, IntPtr data) {
                Target t = Read(hwnd);
                if (t != null) list.Add(t);
                return !cancelled;
            }, IntPtr.Zero);
            Check();
            return list;
        }

        public void Verify(bool front) {
            Check();
            if (Locked()) throw new Problem("locked");
            Target now = Read(Handle);
            if (now == null || now.Id != Id) throw new Problem("window_closed");
            if (now.Frame != Frame) throw new Problem("window_changed");
            if (front && GetForegroundWindow() != Handle) throw new Problem("focus_changed");
        }

        public void Hit(Point point) {
            if (!Frame.Contains(point) || GetAncestor(WindowFromPoint(point), 2) != Handle)
                throw new Problem("obscured");
        }

        public Point Pixel(Obj action, string x, string y) {
            int px = Number(action, x), py = Number(action, y);
            int w = Number(action, "imageWidth"), h = Number(action, "imageHeight");
            if (px < 0 || py < 0 || px >= w || py >= h) throw new Problem("invalid_point");
            return new Point(Frame.Left + (int)((px + 0.5) * Frame.Width / w),
                             Frame.Top + (int)((py + 0.5) * Frame.Height / h));
        }

        public Obj Capture(bool preview) {
            // Print the specified HWND. A desktop rectangle can include an overlapping, unshared app.
            if ((long)Frame.Width * Frame.Height > 64000000) throw new Problem("frame_too_large");
            double scale = Math.Min(1, (preview ? 760.0 : 1728.0) / Math.Max(Frame.Width, Frame.Height));
            int w = Math.Max(1,(int)Math.Round(Frame.Width * scale)), h = Math.Max(1,(int)Math.Round(Frame.Height * scale));
            using (var raw = new Bitmap(Frame.Width, Frame.Height, PixelFormat.Format24bppRgb))
            using (var frame = new Bitmap(w,h,PixelFormat.Format24bppRgb))
            using (var stream = new MemoryStream()) {
                using (Graphics device = Graphics.FromImage(raw)) {
                    IntPtr hdc = device.GetHdc();
                    try { if (!PrintWindow(Handle, hdc, 2)) throw new Problem("capture_failed"); }
                    finally { device.ReleaseHdc(hdc); }
                }
                using (Graphics target = Graphics.FromImage(frame)) {
                    target.InterpolationMode = InterpolationMode.HighQualityBicubic;
                    target.DrawImage(raw, 0,0,w,h);
                }
                frame.Save(stream, ImageFormat.Jpeg);
                return new Obj { {"width",w}, {"height",h}, {"jpeg", Convert.ToBase64String(stream.ToArray())} };
            }
        }
    }

    // Window-local paths keep enumeration and later UI Automation lookup on the same tree.
    private static Obj Describe(AutomationElement e, string path) {
        bool password = e.Current.IsPassword;
        var info = new Obj { {"role",e.Current.ControlType.ProgrammaticName.Replace("ControlType.","")},
            {"name",password ? "" : Short(e.Current.Name)}, {"path",path} };
        if (password) { info["protected"] = true; return info; }
        if (e.Current.HasKeyboardFocus) info["focused"] = true;
        object pattern;
        if (e.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
            var value = ((ValuePattern)pattern).Current;
            if (e.Current.IsEnabled && !value.IsReadOnly) info["editable"] = true;
            if (!String.IsNullOrEmpty(value.Value)) info["value"] = Short(value.Value);
        }
        if (e.Current.IsEnabled && e.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) info["pressable"] = true;
        return info;
    }
    private static void Walk(AutomationElement parent, string path, List<Obj> controls, Stopwatch timer, ref int visited) {
        var walker = TreeWalker.ControlViewWalker;
        var item = walker.GetFirstChild(parent);
        int n = 0;
        while (item != null && visited < 900 && controls.Count < 160 && timer.ElapsedMilliseconds < 2000) {
            Check();
            visited++;
            var childPath = path + (path.Length == 0 ? "" : ".") + n;
            var info = Describe(item, childPath);
            if (!info.ContainsKey("protected")) {
                if (Str(info,"name").Length != 0 || info.ContainsKey("value") || info.ContainsKey("editable") ||
                    info.ContainsKey("pressable") || info.ContainsKey("focused")) controls.Add(info);
                Walk(item, childPath, controls, timer, ref visited);
            }
            item = walker.GetNextSibling(item);
            n++;
        }
    }
    private static AutomationElement Lookup(Target target, Obj control) {
        var walker = TreeWalker.ControlViewWalker;
        var item = AutomationElement.FromHandle(target.Handle);
        string path = Str(control,"path");
        foreach (var part in path.Split('.')) {
            Check();
            int index;
            if (!Int32.TryParse(part, out index) || index < 0 || item.Current.IsPassword) throw new Problem("stale_control");
            item = walker.GetFirstChild(item);
            for (int n=0; n<index && item!=null; n++) item = walker.GetNextSibling(item);
            if (item == null) throw new Problem("stale_control");
        }
        Obj info = Describe(item, path);
        if (info.ContainsKey("protected") || Str(info,"name") != Str(control,"name") ||
            Str(info,"role") != Str(control,"role")) throw new Problem("stale_control");
        return item;
    }
    private static AutomationElement Focused(Target target) {
        var focused = AutomationElement.FocusedElement;
        if (focused == null || focused.Current.IsPassword) throw new Problem("focus_changed");
        var root = AutomationElement.FromHandle(target.Handle);
        var walker = TreeWalker.RawViewWalker;
        for (var p=focused; p!=null; p=walker.GetParent(p)) {
            if (Automation.Compare(p,root)) return focused;
            if (p.Current.ControlType == ControlType.Window) break;
        }
        throw new Problem("focus_changed");
    }

    private sealed class Marker : Form {
        private readonly Point? position;
        private int radius;
        protected override bool ShowWithoutActivation { get { return true; } }
        protected override CreateParams CreateParams {
            get {
                var p = base.CreateParams;
                p.ExStyle |= 0x08000000 | 0x00000080 | 0x20; // no activate, tool window, transparent
                return p;
            }
        }
        public Marker(Rectangle bounds, Point? point) {
            FormBorderStyle = FormBorderStyle.None;
            StartPosition = FormStartPosition.Manual;
            ShowInTaskbar = false;
            TopMost = true;
            BackColor = TransparencyKey = Color.Magenta;
            Bounds = bounds;
            if (point.HasValue) position = new Point(point.Value.X - bounds.Left, point.Value.Y - bounds.Top);
        }
        protected override void OnPaint(PaintEventArgs e) {
            using (var pen = new Pen(SystemColors.Highlight, 3)) {
                e.Graphics.DrawRectangle(pen, 2,2, Math.Max(0,Width-5),Math.Max(0,Height-5));
                if (position.HasValue) e.Graphics.DrawEllipse(pen, position.Value.X-radius,
                    position.Value.Y-radius, radius*2,radius*2);
            }
        }
        public void Pulse() {
            Show();
            for (int frame=0; frame<10; frame++) {
                Check();
                radius = 20 - frame;
                Refresh();
                Application.DoEvents();
                Thread.Sleep(18);
            }
            Hide();
        }
    }

    private static Input Key(ushort code, bool up, bool unicode) {
        var k = new Keyboard { Key = unicode ? (ushort)0 : code, Scan = unicode ? code : (ushort)0,
            Flags = (up ? 2u : 0u) | (unicode ? 4u : 0u) };
        return new Input { Type = 1, Data = new Payload { Key = k } };
    }
    private static Input Button(uint flags, uint data = 0) {
        return new Input { Type = 0, Data = new Payload { Mouse = new Mouse { Flags = flags, Data = data } } };
    }
    private static Input Move(Point point) {
        int left = GetSystemMetrics(76), top = GetSystemMetrics(77);
        int width = GetSystemMetrics(78), height = GetSystemMetrics(79);
        if (!new Rectangle(left,top,width,height).Contains(point)) throw new Problem("invalid_point");
        var mouse = new Mouse { X = (int)((point.X-left+0.5)*65536/width), Y = (int)((point.Y-top+0.5)*65536/height),
            Flags = 0x0001 | 0x4000 | 0x8000 }; // move, virtual screen, absolute
        return new Input { Type = 0, Data = new Payload { Mouse = mouse } };
    }

    private static void Send(params Input[] inputs) {
        Check();
        injectedInput = unchecked((uint)Environment.TickCount);
        for (int i=0; i<inputs.Length; i++) {
            if (inputs[i].Type == 0) inputs[i].Data.Mouse.Time = injectedInput;
            else inputs[i].Data.Key.Time = injectedInput;
        }
        int size = Marshal.SizeOf(typeof(Input));
        uint sent = SendInput((uint)inputs.Length,inputs,size);
        if (sent != inputs.Length) {
            // A partial SendInput may have left a modifier or mouse button down.
            for (int n=(int)sent-1; n>=0; n--) {
                var input=inputs[n];
                if (input.Type==1 && (input.Data.Key.Flags & 2)==0) {
                    input.Data.Key.Flags |= 2;
                    SendInput(1,new[]{input},size);
                } else if (input.Type==0 && (input.Data.Mouse.Flags & (2u|8u))!=0) {
                    SendInput(1,new[]{Button(input.Data.Mouse.Flags<<1)},size);
                }
            }
            throw new Problem("input_failed");
        }
    }
    private static void TypeText(Target target, string text) {
        var field = Focused(target);
        int i=0;
        while (i<text.Length) {
            target.Verify(true);
            if (!Automation.Compare(field,Focused(target))) throw new Problem("focus_changed");
            var chars = new List<Input>();
            do {
                char c=text[i++];
                chars.Add(Key(c,false,true));
                chars.Add(Key(c,true,true));
            } while (i<text.Length && (chars.Count < 64 || Char.IsHighSurrogate(text[i-1])));
            Send(chars.ToArray());
        }
    }
    private static void Chord(System.Collections.IList names) {
        var codes = new Dictionary<string,ushort> {
            {"ctrl",17},{"alt",18},{"shift",16},{"meta",91},{"cmd",91},{"tab",9},{"enter",13},{"escape",27},
            {"space",32},{"backspace",8},{"delete",46},{"insert",45},{"home",36},{"end",35},{"pageup",33},
            {"pagedown",34},{"left",37},{"up",38},{"right",39},{"down",40},{"-",189},{"=",187},{",",188},
            {".",190},{"/",191},{"[",219},{"]",221},{";",186},{"'",222}
        };
        var keys = new List<ushort>();
        if (names == null || names.Count < 1 || names.Count > 5) throw new Problem("invalid_key");
        foreach (var raw in names) {
            var name=raw as string;
            ushort code;
            if (String.IsNullOrEmpty(name)) throw new Problem("invalid_key");
            if (name.Length == 1 && ((name[0]>='a' && name[0]<='z') || (name[0]>='0' && name[0]<='9')))
                code=Char.ToUpperInvariant(name[0]);
            else if (!codes.TryGetValue(name, out code)) throw new Problem("invalid_key");
            bool mod = code==16 || code==17 || code==18 || code==91;
            if (mod != (keys.Count < names.Count-1)) throw new Problem("invalid_key");
            keys.Add(code);
        }
        List<Input> events=new List<Input>();
        foreach (ushort key in keys) events.Add(Key(key,false,false));
        keys.Reverse();
        foreach (ushort key in keys) events.Add(Key(key,true,false));
        Send(events.ToArray());
    }

    private static void Activate(Target target) {
        target.Verify(false);
        if (GetForegroundWindow() != target.Handle && !SetForegroundWindow(target.Handle))
            throw new Problem("activate_failed");
        target.Verify(true);
    }
    private static void Act(Obj request, Target target) {
        Obj action = (Obj)request["action"];
        string kind = Str(action,"kind");
        if (target.Frame.Width != Number(action,"windowWidth") || target.Frame.Height != Number(action,"windowHeight"))
            throw new Problem("window_changed");
        bool semantic = kind=="press" || kind=="setValue";
        bool pointer = kind=="click" || kind=="doubleClick" || kind=="rightClick" || kind=="drag" || kind=="scroll";
        Point? position = null;
        initialInput = LastEvent();
        watching = true;
        if (semantic) {
            var item=Lookup(target,(Obj)action["control"]);
            var bounds=item.Current.BoundingRectangle;
            if (!bounds.IsEmpty && !item.Current.IsOffscreen)
                position = new Point((int)(bounds.Left+bounds.Width/2),(int)(bounds.Top+bounds.Height/2));
        } else {
            foreach (int key in new[]{1,2,4,16,17,18,91,92}) {
                if (GetAsyncKeyState(key)<0) throw new Problem("user_active");
            }
            if (pointer) position = target.Pixel(action,"x","y");
            if (kind=="activate") { Activate(target); return; }
            if (GetForegroundWindow() != target.Handle) {
                int pid;
                GetWindowThreadProcessId(GetForegroundWindow(),out pid);
                if (pid != owner) throw new Problem("focus_changed");
                Activate(target);
            }
        }
        if ((bool)request["animate"]) {
            using (var marker = new Marker(target.Frame,position)) marker.Pulse();
        }
        target.Verify(!semantic);
        if (semantic) {
            var item = Lookup(target,(Obj)action["control"]);
            object pattern;
            target.Verify(false);
            if (kind=="press") {
                if (!item.TryGetCurrentPattern(InvokePattern.Pattern,out pattern)) throw new Problem("not_pressable");
                Check();
                ((InvokePattern)pattern).Invoke();
            } else {
                if (!item.TryGetCurrentPattern(ValuePattern.Pattern,out pattern)) throw new Problem("not_editable");
                Check();
                ((ValuePattern)pattern).SetValue(Str(action,"text"));
            }
        } else if (kind=="type") TypeText(target, Str(action,"text"));
        else if (kind=="key") {
            Focused(target);
            target.Verify(true);
            Chord(action["keys"] as System.Collections.IList);
        } else if (pointer) {
            Point start=position.Value;
            target.Hit(start);
            if (kind=="drag") {
                Point end=target.Pixel(action,"toX","toY");
                target.Hit(end);
                Send(Move(start),Button(2));
                try {
                    for (int step=1;step<=16;step++) {
                        target.Verify(true);
                        var next = new Point(start.X+(end.X-start.X)*step/16,start.Y+(end.Y-start.Y)*step/16);
                        target.Hit(next);
                        Send(Move(next));
                        Thread.Sleep(12);
                    }
                } finally {
                    SendInput(1,new[]{Button(4)},Marshal.SizeOf(typeof(Input)));
                }
            } else if (kind=="scroll") {
                int delta=Number(action,"delta");
                if (delta < -3000 || delta > 3000) throw new Problem("invalid_scroll");
                Send(Move(start),Button(0x0800,unchecked((uint)-delta)));
            } else {
                bool right=kind=="rightClick";
                Send(Move(start),Button(right?8u:2u),Button(right?16u:4u));
                if (kind=="doubleClick") {
                    target.Verify(true);
                    target.Hit(start);
                    Send(Button(2),Button(4));
                }
            }
        } else throw new Problem("invalid_action");
    }
    private static Obj Run(Obj request) {
        owner=Number(request,"owner");
        string op=Str(request,"op");
        if (op=="status" || op=="request") {
            return new Obj { {"platform","windows"}, {"accessibility",true}, {"screenRecording",true}, {"locked",Locked()} };
        }
        var targets=Target.All();
        if (op=="windows") return new Obj { {"windows",targets.ConvertAll(t => t.Info())} };
        var target=targets.Find(t => t.Id==Str(request,"target"));
        if (target == null) throw new Problem("window_closed");
        if (op=="act") {
            Act(request,target);
            return new Obj { {"dispatched",true} };
        }
        if (op!="observe" && op!="preview") throw new Problem("invalid_request");
        Obj frame=target.Capture(op=="preview");
        if (op=="observe") {
            frame["window"]=target.Info();
            frame["front"]=target.Handle==GetForegroundWindow();
            var controls=new List<Obj>();
            int visited=0;
            try { Walk(AutomationElement.FromHandle(target.Handle),"",controls,Stopwatch.StartNew(),ref visited); }
            catch (ElementNotAvailableException) { controls.Clear(); }
            catch (UnauthorizedAccessException) { controls.Clear(); }
            catch (COMException) { controls.Clear(); }
            frame["controls"]=controls;
        }
        target.Verify(false);
        return frame;
    }

    [MTAThread]
    private static void Main() {
        Console.InputEncoding = Console.OutputEncoding = new UTF8Encoding(false);
        Obj response;
        try {
            SetProcessDpiAwarenessContext(DpiPerMonitorV2);
            var request=Json.Deserialize<Obj>(Console.ReadLine());
            // Windows has no cooperative SIGTERM. The Host closes stdin on cancellation, so a
            // running drag leaves the loop and releases the button before the process exits.
            var stop=new Thread(delegate() {
                try { Console.ReadLine(); } catch (IOException) {}
                cancelled = true;
            });
            stop.IsBackground=true;
            stop.Start();
            response=Run(request);
        } catch (Problem error) { response=new Obj { {"error",error.Message} }; }
          catch (ElementNotAvailableException) { response=new Obj { {"error","stale_control"} }; }
          catch (UnauthorizedAccessException) { response=new Obj { {"error","access_denied"} }; }
          catch (Exception) { response=new Obj { {"error","native_failure"} }; }
        Console.Write(Json.Serialize(response));
    }
}
