// Free up memory and Reset, for server.mjs. Runs once, prints one line of JSON, and
// leaves. It only works on your own programs, never on Windows' own.
//   tidy list <server pid>                    what is open, and what runs in the background
//   tidy close <server pid> <ids> [force]     ask those to close (force: end what is still open)
//   tidy trim <server pid>                    ask Windows to take back memory apps hold but aren't using
// An id is "p<process>:<start time>" or "w<window>:<process>", so a number Windows
// has since given to another program is never mistaken for the old one.
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;

static class Tidy
{
    delegate bool EnumProc(IntPtr h, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc p, IntPtr l);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetWindow(IntPtr h, uint what);
    [DllImport("user32.dll")] static extern bool IsHungAppWindow(IntPtr h);
    [DllImport("user32.dll")] static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out int pid);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
    [DllImport("user32.dll")] static extern bool PostMessageW(IntPtr h, uint m, IntPtr w, IntPtr l);
    [DllImport("dwmapi.dll")] static extern int DwmGetWindowAttribute(IntPtr h, int what, out int value, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool TerminateProcess(IntPtr h, uint code);
    [DllImport("kernel32.dll")] static extern bool ProcessIdToSessionId(int pid, out int session);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder s, ref int size);
    [DllImport("kernel32.dll")] static extern bool GetProcessTimes(IntPtr h, out long start, out long end, out long kernel, out long user);
    [DllImport("kernel32.dll")] static extern bool K32EmptyWorkingSet(IntPtr h);
    [DllImport("kernel32.dll")] static extern bool K32GetProcessMemoryInfo(IntPtr h, ref Memory m, int size);
    [StructLayout(LayoutKind.Sequential)] struct Memory { public int Size, Faults; public UIntPtr PeakSet, Set, A, B, C, D, Page, PeakPage, Private, PrivateSet, Shared; }
    [DllImport("kernel32.dll")] static extern bool GlobalMemoryStatusEx(ref MemoryStatus m);
    [StructLayout(LayoutKind.Sequential)] struct MemoryStatus { public int Size, Load; public ulong Total, Free, PageTotal, PageFree, VirtualTotal, VirtualFree, Extended; }
    [DllImport("kernel32.dll")] static extern IntPtr CreateToolhelp32Snapshot(uint flags, int pid);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32FirstW(IntPtr s, ref Entry e);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool Process32NextW(IntPtr s, ref Entry e);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct Entry { public int Size, Usage, Pid; public IntPtr Heap; public int Module, Threads, Parent, Priority, Flags; [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] public string Exe; }
    [DllImport("ntdll.dll")] static extern int NtQueryInformationProcess(IntPtr h, int what, IntPtr data, int size, out int needed);
    [DllImport("iphlpapi.dll")] static extern int GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int what, int reserved);

    class Proc { public int Pid, Parent; public string Exe, Path; public long Start, Cpu; public ulong Memory; public Proc Root; public string Id { get { return "p" + Pid + ":" + Start; } } }
    class Win { public IntPtr Handle; public int Pid; public string Title; public bool Stuck; public string Id { get { return "w" + Handle.ToInt64() + ":" + Pid; } } }

    static readonly Dictionary<int, Proc> procs = new Dictionary<int, Proc>();
    static readonly List<Win> windows = new List<Win>();
    static readonly string windir = Environment.GetFolderPath(Environment.SpecialFolder.Windows) + "\\";
    static readonly HashSet<string> Ours = new HashSet<string> { "hardware monitor", "hardware monitor strip", "hardware monitor tidy", "hardware monitor tuning", "app bar" };
    static readonly HashSet<string> Tools = new HashSet<string> { "node", "python", "pythonw", "powershell", "pwsh", "cmd", "bash", "sh", "git", "bun", "deno", "java", "ruby", "ffmpeg", "chrome-headless-shell", "wscript", "cscript", "npm", "uv", "uvx", "timeout", "sleep", "conhost" };
    static readonly HashSet<string> Hosts = new HashSet<string> { "explorer", "applicationframehost" }; // only their windows are ever closed
    static readonly string[] Parts = { "MicrosoftWindows.", "Microsoft.Widgets", "Microsoft.StartExperiences", "Microsoft.SecHealthUI" }; // Windows features that come as Store apps
    static HashSet<int> keep = new HashSet<int>();

    static void Look(int server)
    {
        int mine, session;
        ProcessIdToSessionId(Process.GetCurrentProcess().Id, out mine);
        IntPtr snap = CreateToolhelp32Snapshot(2, 0);
        var e = new Entry { Size = Marshal.SizeOf(typeof(Entry)) };
        if (Process32FirstW(snap, ref e)) do
        {
            if (!ProcessIdToSessionId(e.Pid, out session) || session != mine) continue;
            IntPtr h = OpenProcess(0x1000 | 0x1, false, e.Pid); // look, and end. What Windows won't let us end is left out
            if (h == IntPtr.Zero) continue;
            var p = new Proc { Pid = e.Pid, Parent = e.Parent, Exe = Path.GetFileNameWithoutExtension(e.Exe).ToLowerInvariant() };
            var s = new StringBuilder(1024); int n = s.Capacity;
            if (QueryFullProcessImageNameW(h, 0, s, ref n)) p.Path = s.ToString();
            long end, kernel, user;
            GetProcessTimes(h, out p.Start, out end, out kernel, out user);
            p.Cpu = kernel + user;
            var m = new Memory { Size = Marshal.SizeOf(typeof(Memory)) };
            if (K32GetProcessMemoryInfo(h, ref m, m.Size)) p.Memory = m.PrivateSet.ToUInt64();
            CloseHandle(h);
            if (p.Path != null) procs[p.Pid] = p;
        } while (Process32NextW(snap, ref e));
        CloseHandle(snap);

        EnumWindows(delegate(IntPtr h, IntPtr l)
        {
            int pid, cloaked;
            if (!IsWindowVisible(h) || GetWindow(h, 4) != IntPtr.Zero || (GetWindowLongPtr(h, -20).ToInt64() & 0x80) != 0) return true;
            GetWindowThreadProcessId(h, out pid);
            Proc p;
            if (!procs.TryGetValue(pid, out p)) return true;
            // 2: on another desktop, still open. A sleeping Store app looks the same, so those are left out.
            if (DwmGetWindowAttribute(h, 14, out cloaked, 4) == 0 && cloaked != 0 && (cloaked != 2 || IsWindows(p))) return true;
            var t = new StringBuilder(256); var c = new StringBuilder(64);
            GetWindowTextW(h, t, 256); GetClassNameW(h, c, 64);
            if (t.Length == 0 || c.ToString() == "Progman" || c.ToString() == "WorkerW") return true;
            if (p.Exe == "explorer" && c.ToString() != "CabinetWClass") return true;
            if (p.Path.IndexOf("\\SystemApps\\", StringComparison.OrdinalIgnoreCase) >= 0) return true; // the Start menu, search, the touch keyboard
            windows.Add(new Win { Handle = h, Pid = pid, Title = t.ToString(), Stuck = IsHungAppWindow(h) });
            return true;
        }, IntPtr.Zero);

        // A program belongs to whichever app started it, up to the Windows desktop.
        foreach (Proc p in procs.Values)
        {
            Proc root = p, up;
            for (int i = 0; i < 40 && procs.TryGetValue(root.Parent, out up) && up.Start <= root.Start && !IsWindows(up); i++) root = up;
            p.Root = root;
        }
        // Never this monitor, or whatever started this.
        int at = server;
        Proc k;
        if (procs.TryGetValue(server, out k)) foreach (Proc p in procs.Values) { for (Proc q = p; q != null; ) { if (q.Pid == at) { keep.Add(p.Pid); break; } Proc up; q = procs.TryGetValue(q.Parent, out up) && up.Start <= q.Start && up != q ? up : null; } }
        foreach (Proc p in procs.Values) if (Ours.Contains(p.Exe)) keep.Add(p.Pid);
    }

    static bool IsWindows(Proc p)
    {
        if (p.Path == null) return true;
        if (Tools.Contains(p.Exe)) return false; // PowerShell and the like live in the Windows folder too
        return p.Path.StartsWith(windir, StringComparison.OrdinalIgnoreCase) || Parts.Any(x => p.Path.IndexOf("\\WindowsApps\\" + x, StringComparison.OrdinalIgnoreCase) >= 0);
    }

    static string NameOf(Proc p)
    {
        try { string d = FileVersionInfo.GetVersionInfo(p.Path).FileDescription; if (!String.IsNullOrWhiteSpace(d)) return d.Trim().EndsWith(".exe", StringComparison.OrdinalIgnoreCase) ? d.Trim().Substring(0, d.Trim().Length - 4) : d.Trim(); } catch (Exception) { }
        return p.Exe;
    }
    // For Node, Python and the like: the script it runs, as "folder/file".
    static string Script(Proc p)
    {
        IntPtr h = OpenProcess(0x1000, false, p.Pid);
        if (h == IntPtr.Zero) return null;
        IntPtr data = Marshal.AllocHGlobal(70000);
        try
        {
            int needed;
            if (NtQueryInformationProcess(h, 60, data, 70000, out needed) != 0) return null;
            int length = Marshal.ReadInt16(data) & 0xFFFF;
            string line = Marshal.PtrToStringUni(Marshal.ReadIntPtr(data, 8), length / 2);
            foreach (string end in new[] { ".mjs", ".cjs", ".js", ".ts", ".py", ".ps1", ".cmd", ".bat", ".sh" })
            {
                int stop = line.IndexOf(end, StringComparison.OrdinalIgnoreCase);
                while (stop >= 0 && stop + end.Length < line.Length && Char.IsLetterOrDigit(line[stop + end.Length])) stop = line.IndexOf(end, stop + 1, StringComparison.OrdinalIgnoreCase);
                if (stop < 0) continue;
                string upTo = line.Substring(0, stop + end.Length);
                string[] parts = upTo.Split('\\', '/');
                string file = parts[parts.Length - 1].Split('"', ' ').Last(), folder = parts.Length > 1 && file == parts[parts.Length - 1] ? parts[parts.Length - 2] : "";
                return folder == "" || folder.Contains("\"") || folder.Contains(":") ? file : folder + "/" + file;
            }
            return null;
        }
        finally { Marshal.FreeHGlobal(data); CloseHandle(h); }
    }
    static Dictionary<int, SortedSet<int>> Serving()
    {
        var found = new Dictionary<int, SortedSet<int>>();
        foreach (int family in new[] { 2, 23 })
        {
            int size = 0;
            GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 3, 0); // 3: only what is listening
            size += 4096;
            IntPtr t = Marshal.AllocHGlobal(size);
            if (GetExtendedTcpTable(t, ref size, false, family, 3, 0) == 0)
                for (int i = 0, n = Marshal.ReadInt32(t), row = family == 2 ? 24 : 56; i < n; i++)
                {
                    int at = 4 + i * row, port = Marshal.ReadInt32(t, at + (family == 2 ? 8 : 20)), pid = Marshal.ReadInt32(t, at + (family == 2 ? 20 : 52));
                    port = ((port & 0xFF) << 8) | ((port >> 8) & 0xFF);
                    if (!found.ContainsKey(pid)) found[pid] = new SortedSet<int>();
                    found[pid].Add(port);
                }
            Marshal.FreeHGlobal(t);
        }
        return found;
    }

    static object List()
    {
        var serving = Serving();
        var before = procs.Values.ToDictionary(p => p.Pid, p => p.Cpu);
        Thread.Sleep(500); // to see which are doing something
        var busy = new HashSet<int>();
        foreach (Proc p in procs.Values)
        {
            IntPtr h = OpenProcess(0x1000, false, p.Pid);
            if (h == IntPtr.Zero) continue;
            long a, b, k, u;
            if (GetProcessTimes(h, out a, out b, out k, out u) && k + u - before[p.Pid] > 100000) busy.Add(p.Pid); // over 10 ms of work
            CloseHandle(h);
        }
        var apps = new List<object>();
        var usable = procs.Values.Where(p => !keep.Contains(p.Pid) && !keep.Contains(p.Root.Pid));

        // One row per app: every copy with the same program file, except tools, where each copy is its own thing.
        foreach (var group in usable.Where(p => !IsWindows(p.Root)).GroupBy(p => Tools.Contains(p.Root.Exe) ? p.Root.Id : p.Root.Path.ToLowerInvariant()))
        {
            Proc root = group.OrderBy(p => p.Start).First(p => p.Root == p);
            if (root.Exe == "conhost" || root.Exe == "openconsole") continue; // the text window behind another program
            var pids = new HashSet<int>(group.Select(p => p.Pid));
            var open = windows.Where(w => pids.Contains(w.Pid)).ToList();
            var ports = new SortedSet<int>(group.Where(p => serving.ContainsKey(p.Pid)).SelectMany(p => serving[p.Pid]));
            bool tool = Tools.Contains(root.Exe);
            Proc up;
            bool orphan = !procs.TryGetValue(root.Parent, out up) || up.Start > root.Start;
            bool old = DateTime.UtcNow.ToFileTimeUtc() - root.Start > 10L * 60 * 10000000;
            apps.Add(new
            {
                id = root.Exe, name = NameOf(root), script = tool ? Script(root) : null, open = open.Count > 0,
                titles = open.Select(w => w.Title).Take(3).ToArray(), windows = open.Count,
                stuck = open.Any(w => w.Stuck), claude = group.Any(p => p.Exe == "claude"),
                leftover = tool && open.Count == 0 && orphan && old && ports.Count == 0 && !group.Any(p => busy.Contains(p.Pid)),
                ports = ports.Take(3).ToArray(), since = (root.Start - 116444736000000000L) / 10000, memory = group.Aggregate(0UL, (n, p) => n + p.Memory),
                ids = open.Count > 0 ? open.Select(w => w.Id).ToArray() : group.Where(p => p.Root == p).Select(p => p.Id).ToArray(),
            });
        }
        // File Explorer, Settings and the like belong to Windows, so only their windows can be closed.
        foreach (var group in windows.Where(w => IsWindows(procs[w.Pid].Root) && !keep.Contains(w.Pid)).GroupBy(w => procs[w.Pid].Exe == "applicationframehost" ? w.Id : procs[w.Pid].Exe))
        {
            Proc p = procs[group.First().Pid];
            apps.Add(new { id = p.Exe, name = p.Exe == "explorer" ? "File Explorer" : p.Exe == "applicationframehost" ? group.First().Title : NameOf(p), script = (string)null, open = true, titles = group.Select(w => w.Title).Take(3).ToArray(), windows = group.Count(), stuck = group.Any(w => w.Stuck), claude = false, leftover = false, ports = new int[0], since = 0L, memory = Hosts.Contains(p.Exe) ? 0UL : p.Memory, ids = group.Select(w => w.Id).ToArray() });
        }
        return new { apps = apps };
    }

    static void End(Proc root)
    {
        // The app, then everything it started.
        foreach (Proc p in procs.Values.Where(x => x.Root == root || x == root).OrderBy(x => x == root ? 0 : 1).ToList())
        {
            if (keep.Contains(p.Pid) || (IsWindows(p) && p != root)) continue;
            IntPtr h = OpenProcess(0x1001, false, p.Pid);
            if (h == IntPtr.Zero) continue;
            long start, a, b, c;
            if (GetProcessTimes(h, out start, out a, out b, out c) && start == p.Start) TerminateProcess(h, 1);
            CloseHandle(h);
        }
    }
    static object Close(string[] ids, bool force)
    {
        var waiting = new List<Win>();
        var ended = new List<Proc>();
        foreach (string id in ids)
        {
            Win w = windows.FirstOrDefault(x => x.Id == id);
            Proc p = procs.Values.FirstOrDefault(x => x.Id == id);
            if (w != null && !keep.Contains(w.Pid))
            {
                Proc owner = procs[w.Pid];
                // Only a stuck app, or one the person chose to force, is ended without being asked.
                if ((w.Stuck || force) && !IsWindows(owner) && !IsWindows(owner.Root)) { End(owner.Root); ended.Add(owner); }
                else { PostMessageW(w.Handle, 0x10, IntPtr.Zero, IntPtr.Zero); }
                waiting.Add(w);
            }
            else if (p != null && p.Root == p && !keep.Contains(p.Pid) && !IsWindows(p) && !windows.Any(x => procs[x.Pid].Root == p)) { End(p); ended.Add(p); }
        }
        DateTime end = DateTime.Now.AddSeconds(8);
        Func<List<Win>> left = delegate { return waiting.Where(w => IsWindow(w.Handle) && IsWindowVisible(w.Handle)).ToList(); };
        while (DateTime.Now < end && left().Count > 0) Thread.Sleep(200);
        Thread.Sleep(400);
        return new { asked = waiting.Count, ended = ended.Count, still = left().Select(w => w.Id).ToArray() };
    }

    static ulong Free() { var m = new MemoryStatus { Size = Marshal.SizeOf(typeof(MemoryStatus)) }; GlobalMemoryStatusEx(ref m); return m.Free; }
    static object Trim()
    {
        int front;
        GetWindowThreadProcessId(GetForegroundWindow(), out front);
        Proc f;
        Proc using_ = procs.TryGetValue(front, out f) ? f.Root : null; // the app in use is left alone, so it doesn't stutter
        ulong before = Free();
        int count = 0;
        foreach (Proc p in procs.Values.Where(x => x.Root != using_ && !keep.Contains(x.Pid)))
        {
            IntPtr h = OpenProcess(0x1100, false, p.Pid);
            if (h == IntPtr.Zero) continue;
            if (K32EmptyWorkingSet(h)) count++;
            CloseHandle(h);
        }
        Thread.Sleep(1500);
        return new { before = before, after = Free(), programs = count };
    }

    static int Main(string[] args)
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        object answer;
        try
        {
            Look(Int32.Parse(args[1]));
            answer = args[0] == "list" ? List() : args[0] == "trim" ? Trim() : args[0] == "close" ? Close(args[2].Split(','), args.Length > 3 && args[3] == "force") : null;
        }
        catch (Exception problem) { answer = new { error = problem.Message }; }
        Console.WriteLine(new JavaScriptSerializer { MaxJsonLength = 10000000 }.Serialize(answer));
        return 0;
    }
}
