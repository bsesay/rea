// Read only the selected top-level window. PowerShell runs this in a supervised process.
using System;
using System.Collections.Generic;
using System.Text;
using Microsoft.Win32.SafeHandles;
using System.Drawing;
using System.Drawing.Imaging;
using System.IO;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Windows.Automation;

public static class ReaWindowsUI {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern SafeProcessHandle OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
    static extern bool QueryFullProcessImageName(SafeProcessHandle process, uint flags, StringBuilder path, ref int length);
    [DllImport("kernel32.dll")]
    static extern bool GetProcessTimes(SafeProcessHandle process, out long start, out long exit, out long kernel, out long user);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
    [DllImport("user32.dll")] static extern IntPtr GetAncestor(IntPtr h, uint flags);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool GetWindowRect(IntPtr h, out RectangleEdges rect);
    [DllImport("user32.dll")] static extern bool PrintWindow(IntPtr h, IntPtr dc, uint flags);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [StructLayout(LayoutKind.Sequential)]
    struct RectangleEdges { public int left, top, right, bottom; }

    static string Digest(Stream stream) {
        using (var hash = SHA256.Create())
            return BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "").ToLowerInvariant();
    }

    static uint CheckWindow(IntPtr hwnd, int pid) {
        uint owner;
        uint thread = GetWindowThreadProcessId(hwnd, out owner);
        if (thread == 0 || owner != pid ||
            GetAncestor(hwnd, 2) != hwnd || !IsWindowVisible(hwnd))
            throw new ArgumentException("Select a visible top-level HWND belonging to the requested PID.", "window_id");
        return thread;
    }

    static object Screenshot(IntPtr hwnd, List<string> gaps) {
        RectangleEdges r;
        if (IsIconic(hwnd) || !GetWindowRect(hwnd, out r)) {
            gaps.Add("Window is minimized or its dimensions are unavailable.");
            return null;
        }
        int w = checked(r.right - r.left), h = checked(r.bottom - r.top);
        // Bound the source surface to 64 MiB before allocating a GDI bitmap.
        if (w <= 0 || h <= 0 || (long)w * h > 16777216 || w > 32767 || h > 32767) {
            gaps.Add("Window dimensions exceed the capture surface or are empty.");
            return null;
        }
        using (var raw = new Bitmap(w,h,PixelFormat.Format32bppRgb)) {
            using (var g = Graphics.FromImage(raw)) {
                IntPtr dc = g.GetHdc();
                try {
                    if (!PrintWindow(hwnd, dc, 2)) {
                        gaps.Add("PrintWindow refused the selected window.");
                        return null;
                    }
                } finally { g.ReleaseHdc(dc); }
            }
            double scale = Math.Min(1.0, 2048.0 / Math.Max(w,h));
            using (var image = new Bitmap(raw, Math.Max(1,(int)(w*scale)), Math.Max(1,(int)(h*scale))))
            using (var data = new MemoryStream()) {
                image.Save(data, ImageFormat.Png);
                data.Position = 0;
                return new { mime_type="image/png", width=image.Width, height=image.Height,
                    sha256=Digest(data), base64=Convert.ToBase64String(data.ToArray()) };
            }
        }
    }

    sealed class Tree {
        readonly int pid, limit;
        readonly List<string> gaps;
        readonly TreeWalker walker = TreeWalker.RawViewWalker;
        public readonly List<object> nodes = new List<object>();
        int visited;
        public bool truncated;
        public string title = "";
        public Tree(int pid, int limit, List<string> gaps) {
            this.pid = pid; this.limit = limit; this.gaps = gaps;
        }
        void Gap(string reason) {
            truncated = true;
            if (!gaps.Contains(reason)) gaps.Add(reason);
        }
        string Text(string text) {
            if (text == null || text.Length <= 512) return text;
            Gap("Control text clipped to 512 UTF-16 units.");
            return text.Substring(0, Char.IsHighSurrogate(text[511]) ? 511 : 512);
        }
        readonly Dictionary<string,AutomationElement> elements = new Dictionary<string,AutomationElement>();

        // Resolve against the immediately preceding capture and check again on the
        // live raw tree. Never use keyboard focus, desktop coordinates or a fallback.
        public void Apply(AutomationElement root, Step step) {
            AutomationElement previous;
            if (step.path == null || !elements.TryGetValue(String.Join(".", step.path), out previous))
                throw new InvalidOperationException("Control was not admitted in the previous capture.");
            var control = root;
            foreach (int index in step.path) {
                RequireLocal(control);
                var child = walker.GetFirstChild(control);
                for (int i = 0; child != null && i < index; i++) child = walker.GetNextSibling(child);
                if (child == null) throw new InvalidOperationException("Control path disappeared.");
                control = child;
            }
            RequireLocal(control);
            if (!Automation.Compare(control,previous) || !control.Current.IsEnabled)
                throw new InvalidOperationException("The selected control changed or is disabled.");
            object pattern;
            if (step.kind == "click") {
                if (control.TryGetCurrentPattern(InvokePattern.Pattern, out pattern)) {
                    ((InvokePattern)pattern).Invoke();
                    return;
                }
                if (control.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) {
                    ((TogglePattern)pattern).Toggle();
                    return;
                }
            }
            if (step.kind == "key-entry" && control.Current.ControlType == ControlType.Edit &&
                control.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
                var edit = (ValuePattern)pattern;
                if (edit.Current.IsReadOnly) throw new InvalidOperationException("Edit field is read-only.");
                edit.SetValue(step.text);
                return;
            }
            if (step.kind == "scroll" && control.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) {
                var scroll = (ScrollPattern)pattern;
                var amount = step.direction == "increment" ? ScrollAmount.SmallIncrement : ScrollAmount.SmallDecrement;
                if (scroll.Current.VerticallyScrollable) {
                    scroll.Scroll(ScrollAmount.NoAmount,amount);
                    return;
                }
                if (scroll.Current.HorizontallyScrollable) {
                    scroll.Scroll(amount,ScrollAmount.NoAmount);
                    return;
                }
            }
            throw new InvalidOperationException("Selected control does not support this UI Automation action.");
        }
        void RequireLocal(AutomationElement element) {
            if (element.Current.ProcessId != pid || element.Current.IsPassword)
                throw new InvalidOperationException("Cross-process and password controls are excluded.");
        }

        public void Visit(AutomationElement element, int[] path) {
            visited++;
            if (element.Current.ProcessId != pid) {
                Gap("Skipped a control owned by another process.");
                return;
            }
            bool secret = element.Current.IsPassword;
            string name = secret ? null : Text(element.Current.Name);
            if (path.Length == 0) title = name ?? "";
            object pattern;
            object value = null;
            var actions = new List<string>();
            if (secret) Gap("Password control text and descendants omitted.");
            else {
                if (element.TryGetCurrentPattern(ValuePattern.Pattern, out pattern)) {
                    var edit = (ValuePattern)pattern;
                    value = Text(edit.Current.Value);
                    if (!edit.Current.IsReadOnly && element.Current.ControlType == ControlType.Edit)
                        actions.Add("SetValue");
                }
                if (element.TryGetCurrentPattern(InvokePattern.Pattern, out pattern))
                    actions.Add("Invoke");
                if (element.TryGetCurrentPattern(TogglePattern.Pattern, out pattern)) {
                    actions.Add("Toggle");
                    if (value == null) value = ((TogglePattern)pattern).Current.ToggleState.ToString();
                }
                if (element.TryGetCurrentPattern(ScrollPattern.Pattern, out pattern)) {
                    var scroll = ((ScrollPattern)pattern).Current;
                    if (scroll.VerticallyScrollable || scroll.HorizontallyScrollable) {
                        actions.Add("Scroll");
                        if (value == null) value = scroll.VerticallyScrollable ?
                            scroll.VerticalScrollPercent : scroll.HorizontalScrollPercent;
                    }
                }
                elements.Add(String.Join(".",path), element);
            }
            var node = new Dictionary<string,object> {
                {"path",path}, {"role",element.Current.ControlType.ProgrammaticName},
                {"title",name}, {"value",value}, {"actions",actions}, {"children_count",null}
            };
            nodes.Add(node);
            if (secret) return;
            var child = walker.GetFirstChild(element);
            int count = 0;
            while (child != null) {
                if (visited >= limit) { Gap("Accessibility node limit reached."); return; }
                if (path.Length >= 64) { Gap("Accessibility depth limit reached."); return; }
                var next = new int[path.Length+1];
                path.CopyTo(next,0);
                next[path.Length] = count++;
                Visit(child,next);
                child = walker.GetNextSibling(child);
            }
            node["children_count"] = count;
        }
    }

    public sealed class Step {
        public string kind;
        public int[] path;
        public string direction;
        public string text;
        public int milliseconds;
    }

    static AutomationElement WindowRoot(IntPtr hwnd,int pid) {
        var root = AutomationElement.FromHandle(hwnd);
        if (root.Current.ProcessId != pid || (uint)root.Current.NativeWindowHandle != (uint)hwnd.ToInt64())
            throw new InvalidOperationException("UI Automation root identity mismatch.");
        return root;
    }

    public static void Run(int pid, long window, string path, string sha256,
                                 bool accessibility, bool screenshot, int maxNodes, Step[] steps, Action<object> emit) {
        SetProcessDPIAware();
        var hwnd = new IntPtr(window);
        // PROCESS_QUERY_LIMITED_INFORMATION only. Hold this process identity throughout capture.
        using (var process = OpenProcess(0x1000, false, pid)) {
            if (process.IsInvalid) throw new ArgumentException("Cannot query the selected PID.", "pid");
            uint thread = CheckWindow(hwnd, pid);
            long start, exit, kernel, user;
            int length = 32768;
            var image = new StringBuilder(length);
            if (!QueryFullProcessImageName(process,0,image,ref length) ||
                !GetProcessTimes(process,out start,out exit,out kernel,out user) || exit != 0)
                throw new ArgumentException("Cannot verify the running image.", "pid");
            string actual = image.ToString();
            if (!String.Equals(actual,path,StringComparison.OrdinalIgnoreCase))
                throw new ArgumentException("PID executable path differs from the selected PE.", "pid");
            using (var file = File.OpenRead(actual)) {
                if (Digest(file) != sha256)
                    throw new ArgumentException("PID executable digest differs from the selected PE.", "pid");
                Action verify = () => {
                    long current;
                    if (thread != CheckWindow(hwnd,pid) || !GetProcessTimes(process,out current,out exit,out kernel,out user) ||
                        current != start || exit != 0)
                        throw new InvalidOperationException("Window owner changed during capture.");
                };
                Tree previous = null;
                for (int i = -1; i < steps.Length; i++) {
                    if (i >= 0) {
                        var step = steps[i];
                        verify();
                        if (step.kind == "wait") System.Threading.Thread.Sleep(step.milliseconds);
                        else previous.Apply(WindowRoot(hwnd,pid), step);
                        verify();
                    }
                    var gaps = new List<string>();
                    var tree = new Tree(pid,maxNodes,gaps);
                    if (accessibility) {
                        try {
                            tree.Visit(WindowRoot(hwnd,pid),new int[0]);
                        } catch (ElementNotAvailableException) {
                            tree.truncated = true;
                            gaps.Add("A control disappeared while reading the tree.");
                        }
                    }
                    var png = screenshot ? Screenshot(hwnd,gaps) : null;
                    verify();
                    if (png == null && tree.nodes.Count == 0)
                        throw new InvalidOperationException(String.Join(" ",gaps));
                    emit(new {
                        window = new {pid,window_id=window,executable=path,
                            launch_time=(start-116444736000000000L)/10000000.0,
                            title=tree.title},
                        nodes=tree.nodes,truncated=tree.truncated,screenshot=png,gaps
                    });
                    previous = tree;
                }
            }
        }
    }
}
