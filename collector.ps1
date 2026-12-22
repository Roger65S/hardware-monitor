# Reads this PC's hardware once a second and prints one line of JSON per reading.
# Started by server.mjs. Needs no administrator rights and changes nothing.
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using Microsoft.Win32.SafeHandles;

public static class Collector
{
    // ---- Windows performance counters -------------------------------------
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhOpenQueryW(string src, IntPtr user, out IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhAddEnglishCounterW(IntPtr query, string path, IntPtr user, out IntPtr counter);
    [DllImport("pdh.dll")] static extern uint PdhCollectQueryData(IntPtr query);
    [DllImport("pdh.dll", CharSet = CharSet.Unicode)] static extern uint PdhGetFormattedCounterArrayW(IntPtr counter, uint format, ref uint size, ref uint count, IntPtr buffer);
    const uint FMT_DOUBLE_NOCAP = 0x00000200 | 0x00008000;
    const uint PDH_MORE_DATA = 0x800007D2;

    static IntPtr query;
    static IntPtr Add(string path)
    {
        IntPtr c;
        return PdhAddEnglishCounterW(query, path, IntPtr.Zero, out c) == 0 ? c : IntPtr.Zero;
    }

    static Dictionary<string, double> Read(IntPtr counter)
    {
        var result = new Dictionary<string, double>(StringComparer.OrdinalIgnoreCase);
        if (counter == IntPtr.Zero) return result;
        uint size = 0, count = 0;
        if (PdhGetFormattedCounterArrayW(counter, FMT_DOUBLE_NOCAP, ref size, ref count, IntPtr.Zero) != PDH_MORE_DATA) return result;
        IntPtr buffer = Marshal.AllocHGlobal((int)size);
        try
        {
            if (PdhGetFormattedCounterArrayW(counter, FMT_DOUBLE_NOCAP, ref size, ref count, buffer) != 0) return result;
            for (int i = 0; i < count; i++)
            {
                IntPtr item = IntPtr.Add(buffer, i * 24);
                uint status = (uint)Marshal.ReadInt32(item, 8);
                if (status > 1) continue; // 0 = valid, 1 = new data
                string name = Marshal.PtrToStringUni(Marshal.ReadIntPtr(item));
                double value = BitConverter.Int64BitsToDouble(Marshal.ReadInt64(item, 16));
                double old;
                result[name] = result.TryGetValue(name, out old) ? old + value : value;
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
        return result;
    }

    // ---- Memory and process totals ----------------------------------------
    [StructLayout(LayoutKind.Sequential)]
    struct PerfInfo
    {
        public uint Size;
        public UIntPtr CommitTotal, CommitLimit, CommitPeak, PhysicalTotal, PhysicalAvailable, SystemCache, KernelTotal, KernelPaged, KernelNonpaged, PageSize;
        public uint Handles, Processes, Threads;
    }
    [DllImport("psapi.dll")] static extern bool GetPerformanceInfo(out PerfInfo info, uint size);
    [DllImport("kernel32.dll")] static extern ulong GetTickCount64();

    // ---- Drive temperature (standard storage query, opened with no access) -
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    static extern SafeFileHandle CreateFileW(string name, uint access, uint share, IntPtr sec, uint disposition, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool DeviceIoControl(SafeFileHandle h, uint code, byte[] input, int inputLen, byte[] output, int outputLen, out int returned, IntPtr overlapped);

    static int?[] DriveTemperature(int number)
    {
        using (var h = CreateFileW(@"\\.\PhysicalDrive" + number, 0, 3, IntPtr.Zero, 3, 0, IntPtr.Zero))
        {
            if (h.IsInvalid) return null;
            var input = new byte[12];
            BitConverter.GetBytes(52).CopyTo(input, 0); // StorageDeviceTemperatureProperty
            var output = new byte[512];
            int got;
            if (!DeviceIoControl(h, 0x2D1400, input, 12, output, output.Length, out got, IntPtr.Zero) || got < 40) return null;
            if (BitConverter.ToUInt16(output, 12) == 0) return null;
            int warn = BitConverter.ToInt16(output, 10);
            return new int?[] { BitConverter.ToInt16(output, 26), warn > 0 ? (int?)warn : null };
        }
    }

    // ---- Which cores are performance cores and which are efficiency cores --
    [DllImport("kernel32.dll", SetLastError = true)]
    static extern bool GetLogicalProcessorInformationEx(int relation, IntPtr buffer, ref uint length);

    public static int[] CoreClasses()
    {
        var classes = new int[Environment.ProcessorCount];
        uint length = 0;
        GetLogicalProcessorInformationEx(0, IntPtr.Zero, ref length);
        if (length == 0) return classes;
        IntPtr buffer = Marshal.AllocHGlobal((int)length);
        try
        {
            if (!GetLogicalProcessorInformationEx(0, buffer, ref length)) return classes;
            int offset = 0;
            while (offset < length)
            {
                IntPtr record = IntPtr.Add(buffer, offset);
                int size = Marshal.ReadInt32(record, 4);
                int efficiency = Marshal.ReadByte(record, 9);
                ulong mask = (ulong)Marshal.ReadInt64(record, 32);
                for (int bit = 0; bit < 64 && bit < classes.Length; bit++)
                    if ((mask & (1UL << bit)) != 0) classes[bit] = efficiency;
                offset += size;
            }
        }
        finally { Marshal.FreeHGlobal(buffer); }
        return classes;
    }

    // ---- App names ---------------------------------------------------------
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr h);
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)] static extern bool QueryFullProcessImageNameW(IntPtr h, uint flags, StringBuilder name, ref int size);
    static readonly Dictionary<string, string> friendly = new Dictionary<string, string>(StringComparer.OrdinalIgnoreCase);

    static string FriendlyName(string process, List<int> pids)
    {
        string known;
        lock (friendly) if (friendly.TryGetValue(process, out known)) return known;
        string name = process;
        // Some copies of an app may be off limits, so try a few before settling for the file name.
        for (int i = 0; i < pids.Count && i < 12 && name == process; i++)
        {
            IntPtr h = OpenProcess(0x1000, false, pids[i]);
            if (h == IntPtr.Zero) continue;
            try
            {
                var path = new StringBuilder(1024);
                int size = path.Capacity;
                if (QueryFullProcessImageNameW(h, 0, path, ref size))
                {
                    string description = FileVersionInfo.GetVersionInfo(path.ToString()).FileDescription;
                    if (!String.IsNullOrWhiteSpace(description) && description.Trim().Length <= 60) name = description.Trim();
                }
            }
            catch { }
            finally { CloseHandle(h); }
        }
        lock (friendly) friendly[process] = name;
        return name;
    }

    class App { public string Process; public List<int> Pids = new List<int>(); public double Cpu, Memory, Gpu, Reads, Writes; }

    // ---- Files being written -------------------------------------------------
    // Only while the window is open (server.mjs says "files on"). Never saved.
    static readonly object outputLock = new object();
    static readonly object filesLock = new object();
    static Dictionary<string, int> changing = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase), changedBefore = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
    static FileSystemWatcher watcher;
    static readonly string ownFolder = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".hardware-monitor");

    static void Print(string line)
    {
        lock (outputLock) { Console.Out.WriteLine(line); Console.Out.Flush(); }
    }

    static void FileChanged(object sender, FileSystemEventArgs e)
    {
        lock (filesLock)
        {
            int n;
            if (changing.TryGetValue(e.FullPath, out n)) changing[e.FullPath] = n + 1;
            else if (changing.Count < 20000) changing[e.FullPath] = 1;
        }
    }

    static void WatchFiles(bool on, string systemDrive)
    {
        if (on == (watcher != null)) return;
        if (!on) { watcher.Dispose(); watcher = null; lock (filesLock) { changing.Clear(); changedBefore.Clear(); } return; }
        watcher = new FileSystemWatcher(systemDrive + @":\") { IncludeSubdirectories = true, InternalBufferSize = 65536, NotifyFilter = NotifyFilters.LastWrite | NotifyFilters.Size };
        watcher.Changed += FileChanged;
        watcher.EnableRaisingEvents = true;
    }

    // Follow what the server asks for, and stop when the server is gone.
    static void Listen(object systemDrive)
    {
        string line;
        while ((line = Console.In.ReadLine()) != null)
        {
            try { if (line == "files on") WatchFiles(true, (string)systemDrive); else if (line == "files off") WatchFiles(false, null); }
            catch (Exception e) { Console.Error.WriteLine("files: " + e.Message); }
        }
        Environment.Exit(0);
    }

    static void ReportFiles()
    {
        int round = 0;
        while (true)
        {
            Thread.Sleep(2000);
            if (watcher == null) continue;
            var counts = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase);
            lock (filesLock)
            {
                foreach (var d in new[] { changing, changedBefore })
                    foreach (var f in d) { int n; counts[f.Key] = counts.TryGetValue(f.Key, out n) ? n + f.Value : f.Value; }
                if (++round % 3 == 0) { changedBefore = changing; changing = new Dictionary<string, int>(StringComparer.OrdinalIgnoreCase); }
            }
            var order = new List<KeyValuePair<string, int>>(counts);
            order.Sort(delegate(KeyValuePair<string, int> a, KeyValuePair<string, int> b) { return b.Value.CompareTo(a.Value); });
            var o = new StringBuilder("{\"files\":[");
            int shown = 0;
            for (int i = 0; i < order.Count && i < 80 && shown < 20; i++)
            {
                try
                {
                    var file = new FileInfo(order[i].Key);
                    if (!file.Exists || file.FullName.StartsWith(ownFolder, StringComparison.OrdinalIgnoreCase)) continue;
                    string app = shown < 12 ? WhoHas(file.FullName) : null;
                    o.Append(shown++ > 0 ? "," : "").Append("{\"name\":").Append(S(file.Name)).Append(",\"folder\":").Append(S(file.DirectoryName));
                    o.Append(",\"size\":").Append(file.Length).Append(",\"changes\":").Append(order[i].Value);
                    if (app != null) o.Append(",\"id\":").Append(S(app)).Append(",\"app\":").Append(S(FriendlyName(app, new List<int>())));
                    o.Append("}");
                }
                catch (Exception) { } // gone, or not ours to look at
            }
            Print(o.Append("]}").ToString());
        }
    }

    // Which app has a file open, from the same Windows service installers use.
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct FileUser
    {
        public int Pid; public uint StartLow, StartHigh;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 256)] public string App;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 64)] public string Service;
        public int Type; public uint Status, Session; public int Restartable;
    }
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmStartSession(out uint session, int flags, StringBuilder key);
    [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
    [DllImport("rstrtmgr.dll", CharSet = CharSet.Unicode)] static extern int RmRegisterResources(uint session, uint files, string[] names, uint apps, IntPtr a, uint services, string[] s);
    [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] FileUser[] users, ref uint reasons);
    static readonly Dictionary<string, KeyValuePair<DateTime, string>> fileUsers = new Dictionary<string, KeyValuePair<DateTime, string>>(StringComparer.OrdinalIgnoreCase);

    static string WhoHas(string path)
    {
        KeyValuePair<DateTime, string> seen;
        if (fileUsers.TryGetValue(path, out seen) && (DateTime.UtcNow - seen.Key).TotalSeconds < (seen.Value == null ? 6 : 60)) return seen.Value;
        if (fileUsers.Count > 2000) fileUsers.Clear();
        string found = null;
        uint session;
        if (RmStartSession(out session, 0, new StringBuilder(64)) == 0)
        {
            try
            {
                if (RmRegisterResources(session, 1, new[] { path }, 0, IntPtr.Zero, 0, null) == 0)
                {
                    uint needed, count = 4, reasons = 0;
                    var users = new FileUser[4];
                    if (RmGetList(session, out needed, ref count, users, ref reasons) == 0 && count > 0)
                        using (var p = Process.GetProcessById(users[0].Pid)) { found = p.ProcessName; FriendlyName(found, new List<int> { users[0].Pid }); }
                }
            }
            catch (Exception) { }
            finally { RmEndSession(session); }
        }
        fileUsers[path] = new KeyValuePair<DateTime, string>(DateTime.UtcNow, found);
        return found;
    }

    // ---- Network -----------------------------------------------------------
    static NetworkInterface net;
    static long netIn, netOut;
    static DateTime netPicked = DateTime.MinValue;

    static NetworkInterface PickNetwork()
    {
        foreach (var n in NetworkInterface.GetAllNetworkInterfaces())
        {
            if (n.OperationalStatus != OperationalStatus.Up || n.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;
            foreach (var g in n.GetIPProperties().GatewayAddresses)
                if (g.Address != null && g.Address.ToString() != "0.0.0.0" && g.Address.ToString() != "::") return n;
        }
        return null;
    }

    // ---- Open connections: which app is talking to which address -----------
    [DllImport("iphlpapi.dll")] static extern uint GetExtendedTcpTable(IntPtr table, ref int size, bool sort, int family, int tableClass, uint reserved);

    static void AddConnections(int family, Dictionary<string, int> found)
    {
        int size = 0;
        GetExtendedTcpTable(IntPtr.Zero, ref size, false, family, 4, 0);
        if (size == 0) return;
        size += 4096; // room for connections opened in between
        IntPtr table = Marshal.AllocHGlobal(size);
        try
        {
            if (GetExtendedTcpTable(table, ref size, false, family, 4, 0) != 0) return;
            bool v6 = family == 23;
            int rows = Marshal.ReadInt32(table), length = v6 ? 56 : 24;
            for (int i = 0; i < rows; i++)
            {
                IntPtr row = IntPtr.Add(table, 4 + i * length);
                if (Marshal.ReadInt32(row, v6 ? 48 : 0) != 5) continue; // 5 = open
                var bytes = new byte[v6 ? 16 : 4];
                Marshal.Copy(IntPtr.Add(row, v6 ? 24 : 12), bytes, 0, bytes.Length);
                var address = new IPAddress(bytes);
                if (address.IsIPv4MappedToIPv6) address = address.MapToIPv4();
                if (IPAddress.IsLoopback(address)) continue;
                int portAt = v6 ? 44 : 16;
                int port = Marshal.ReadByte(row, portAt) << 8 | Marshal.ReadByte(row, portAt + 1);
                string key = Marshal.ReadInt32(row, v6 ? 52 : 20) + " " + address + " " + port;
                int n;
                found[key] = found.TryGetValue(key, out n) ? n + 1 : 1;
            }
        }
        finally { Marshal.FreeHGlobal(table); }
    }

    static void AppendConnections(StringBuilder o, Dictionary<string, double> processes)
    {
        var names = new Dictionary<string, string>();
        foreach (var key in processes.Keys)
        {
            int split = key.LastIndexOf(':');
            if (split > 0) names[key.Substring(split + 1)] = key.Substring(0, split);
        }
        var found = new Dictionary<string, int>();
        AddConnections(2, found);
        AddConnections(23, found);
        o.Append(",\"connections\":[");
        bool comma = false;
        foreach (var c in found)
        {
            var part = c.Key.Split(' ');
            string process;
            if (!names.TryGetValue(part[0], out process)) continue;
            o.Append(comma ? ",[" : "[").Append(S(process)).Append(",").Append(S(FriendlyName(process, new List<int> { Int32.Parse(part[0]) })));
            o.Append(",").Append(S(part[1])).Append(",").Append(part[2]).Append(",").Append(c.Value).Append("]");
            comma = true;
        }
        o.Append("]");
    }

    // ---- JSON --------------------------------------------------------------
    static string N(double v, int digits)
    {
        if (Double.IsNaN(v) || Double.IsInfinity(v)) return "null";
        return Math.Round(v, digits).ToString("0.###", CultureInfo.InvariantCulture);
    }
    static string S(string s)
    {
        var b = new StringBuilder("\"");
        foreach (char c in s ?? "")
        {
            if (c == '"' || c == '\\') b.Append('\\').Append(c);
            else if (c < 32) b.Append(' ');
            else b.Append(c);
        }
        return b.Append('"').ToString();
    }
    static double Get(Dictionary<string, double> d, string key)
    {
        double v;
        return d.TryGetValue(key, out v) ? v : Double.NaN;
    }

    public static void Run(int systemDisk, string systemDrive)
    {
        PdhOpenQueryW(null, IntPtr.Zero, out query);
        // "Processor Time" (share of time busy) so the total matches the apps added together.
        IntPtr cBusy = Add(@"\Processor Information(*)\% Processor Time");
        IntPtr cFrequency = Add(@"\Processor Information(*)\Actual Frequency");
        IntPtr cPower = Add(@"\Energy Meter(*)\Power");
        IntPtr cRead = Add(@"\PhysicalDisk(*)\Disk Read Bytes/sec");
        IntPtr cWrite = Add(@"\PhysicalDisk(*)\Disk Write Bytes/sec");
        IntPtr cIdle = Add(@"\PhysicalDisk(*)\% Idle Time");
        IntPtr cLatency = Add(@"\PhysicalDisk(*)\Avg. Disk sec/Transfer");
        IntPtr cProcCpu = Add(@"\Process V2(*)\% Processor Time");
        IntPtr cProcMem = Add(@"\Process V2(*)\Working Set - Private");
        IntPtr cProcRead = Add(@"\Process V2(*)\IO Read Bytes/sec");
        IntPtr cProcWrite = Add(@"\Process V2(*)\IO Write Bytes/sec");
        IntPtr cGpu = Add(@"\GPU Engine(*)\Utilization Percentage");
        PdhCollectQueryData(query);

        new Thread(Listen) { IsBackground = true }.Start(systemDrive);
        new Thread(ReportFiles) { IsBackground = true, Priority = ThreadPriority.BelowNormal }.Start();
        int cores = Environment.ProcessorCount;
        string diskPrefix = systemDisk + " ";
        int?[] driveTemp = null;
        string volumes = "[]";
        var clock = Stopwatch.StartNew();
        double lastSeconds = 0;
        long tick = 0;

        while (true)
        {
            // Stay on whole seconds so the graphs are evenly spaced.
            int wait = 1000 - (int)(clock.ElapsedMilliseconds % 1000);
            Thread.Sleep(wait < 50 ? wait + 1000 : wait);
            PdhCollectQueryData(query);
            double seconds = clock.Elapsed.TotalSeconds;
            double elapsed = seconds - lastSeconds;
            lastSeconds = seconds;

            var busy = Read(cBusy);
            var frequency = Read(cFrequency);
            var power = Read(cPower);

            var o = new StringBuilder("{\"t\":");
            o.Append((long)(DateTime.UtcNow - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds);

            double package = Double.NaN;
            foreach (var p in power) if (p.Key.EndsWith("_pkg", StringComparison.OrdinalIgnoreCase)) package = (Double.IsNaN(package) ? 0 : package) + p.Value / 1000;
            o.Append(",\"cpu\":").Append(N(Math.Max(0, Math.Min(100, Get(busy, "_Total"))), 1));
            o.Append(",\"cpuMhz\":").Append(N(Get(frequency, "_Total"), 0));
            o.Append(",\"cpuW\":").Append(package > 0 ? N(package, 1) : "null");
            o.Append(",\"cores\":[");
            for (int i = 0; i < cores; i++) o.Append(i > 0 ? "," : "").Append(N(Math.Max(0, Math.Min(100, Get(busy, "0," + i))), 0));
            o.Append("],\"coreMhz\":[");
            for (int i = 0; i < cores; i++) o.Append(i > 0 ? "," : "").Append(N(Get(frequency, "0," + i), 0));
            o.Append("]");

            PerfInfo info;
            if (GetPerformanceInfo(out info, (uint)Marshal.SizeOf(typeof(PerfInfo))))
            {
                double page = info.PageSize.ToUInt64();
                double total = info.PhysicalTotal.ToUInt64() * page, free = info.PhysicalAvailable.ToUInt64() * page;
                o.Append(",\"mem\":").Append(N(total - free, 0)).Append(",\"memTotal\":").Append(N(total, 0));
                o.Append(",\"memCache\":").Append(N(info.SystemCache.ToUInt64() * page, 0));
                o.Append(",\"commit\":").Append(N(info.CommitTotal.ToUInt64() * page, 0)).Append(",\"commitLimit\":").Append(N(info.CommitLimit.ToUInt64() * page, 0));
                o.Append(",\"processes\":").Append(info.Processes).Append(",\"threads\":").Append(info.Threads);
            }
            o.Append(",\"uptime\":").Append(GetTickCount64() / 1000);

            string disk = null;
            var read = Read(cRead);
            foreach (var k in read.Keys) if (k.StartsWith(diskPrefix)) disk = k;
            if (disk != null)
            {
                o.Append(",\"read\":").Append(N(read[disk], 0)).Append(",\"write\":").Append(N(Get(Read(cWrite), disk), 0));
                o.Append(",\"diskBusy\":").Append(N(Math.Max(0, Math.Min(100, 100 - Get(Read(cIdle), disk))), 1));
                o.Append(",\"diskMs\":").Append(N(Get(Read(cLatency), disk) * 1000, 2));
            }
            if (tick % 3 == 0) driveTemp = DriveTemperature(systemDisk);
            if (driveTemp != null)
                o.Append(",\"diskC\":").Append(driveTemp[0]).Append(",\"diskWarnC\":").Append(driveTemp[1].HasValue ? driveTemp[1].Value.ToString() : "null");

            if (tick % 30 == 0) volumes = Volumes(systemDrive);
            o.Append(",\"volumes\":").Append(volumes);

            AppendNetwork(o, elapsed);
            var memory = Read(cProcMem);
            AppendApps(o, Read(cProcCpu), memory, Read(cGpu), Read(cProcRead), Read(cProcWrite), cores);
            if (tick % 2 == 0) AppendConnections(o, memory);

            Print(o.Append("}").ToString());
            tick++;
        }
    }

    static string Volumes(string systemDrive)
    {
        var parts = new List<string>();
        foreach (var d in DriveInfo.GetDrives())
        {
            try
            {
                if (!d.IsReady || d.TotalSize < 1000000000L || d.DriveType == DriveType.Network) continue;
                parts.Add("{\"name\":" + S(d.Name.Substring(0, 2)) + ",\"used\":" + (d.TotalSize - d.TotalFreeSpace) + ",\"total\":" + d.TotalSize + "}");
            }
            catch { }
        }
        return "[" + String.Join(",", parts.ToArray()) + "]";
    }

    static void AppendNetwork(StringBuilder o, double elapsed)
    {
        try
        {
            if ((DateTime.UtcNow - netPicked).TotalSeconds > 10)
            {
                var picked = PickNetwork();
                netPicked = DateTime.UtcNow;
                if (picked == null || net == null || picked.Id != net.Id)
                {
                    net = picked;
                    if (net != null) { var first = net.GetIPStatistics(); netIn = first.BytesReceived; netOut = first.BytesSent; }
                    elapsed = Double.PositiveInfinity;
                }
                else net = picked;
            }
            if (net == null) return;
            var s = net.GetIPStatistics();
            double down = Math.Max(0, s.BytesReceived - netIn) / elapsed, up = Math.Max(0, s.BytesSent - netOut) / elapsed;
            netIn = s.BytesReceived; netOut = s.BytesSent;
            o.Append(",\"down\":").Append(N(down, 0)).Append(",\"up\":").Append(N(up, 0));
            o.Append(",\"net\":{\"name\":").Append(S(net.Name)).Append(",\"device\":").Append(S(net.Description)).Append(",\"link\":").Append(net.Speed).Append("}");
        }
        catch (NetworkInformationException) { net = null; }
    }

    static void AppendApps(StringBuilder o, Dictionary<string, double> cpu, Dictionary<string, double> memory, Dictionary<string, double> gpu, Dictionary<string, double> reads, Dictionary<string, double> writes, int cores)
    {
        // Graphics use: add up every app on each engine, then take the busiest engine, as Task Manager does.
        var perProcess = new Dictionary<int, double>();
        var perEngine = new Dictionary<string, double>();
        foreach (var g in gpu)
        {
            if (g.Value <= 0) continue;
            int luid = g.Key.IndexOf("_luid_", StringComparison.OrdinalIgnoreCase);
            int type = g.Key.IndexOf("_engtype_", StringComparison.OrdinalIgnoreCase);
            int pid;
            if (luid < 5 || type < 0 || !Int32.TryParse(g.Key.Substring(4, luid - 4), out pid)) continue;
            double best;
            perProcess[pid] = perProcess.TryGetValue(pid, out best) ? Math.Max(best, g.Value) : g.Value;
            string engine = g.Key.Substring(luid + 6, type - luid - 6).ToLowerInvariant();
            double sum;
            perEngine[engine] = perEngine.TryGetValue(engine, out sum) ? sum + g.Value : g.Value;
        }
        var perAdapter = new Dictionary<string, double>();
        foreach (var e in perEngine)
        {
            string adapter = e.Key.Substring(0, e.Key.IndexOf("_phys_"));
            double best;
            perAdapter[adapter] = Math.Min(100, perAdapter.TryGetValue(adapter, out best) ? Math.Max(best, e.Value) : e.Value);
        }
        o.Append(",\"adapters\":{");
        bool comma = false;
        foreach (var a in perAdapter) { o.Append(comma ? "," : "").Append(S(a.Key)).Append(":").Append(N(a.Value, 1)); comma = true; }
        o.Append("}");

        var apps = new Dictionary<string, App>(StringComparer.OrdinalIgnoreCase);
        foreach (var m in memory)
        {
            int split = m.Key.LastIndexOf(':');
            int pid;
            if (split < 1 || !Int32.TryParse(m.Key.Substring(split + 1), out pid) || pid == 0) continue;
            string process = m.Key.Substring(0, split);
            App app;
            if (!apps.TryGetValue(process, out app)) apps[process] = app = new App { Process = process };
            app.Pids.Add(pid);
            app.Memory += m.Value;
            double v;
            if (cpu.TryGetValue(m.Key, out v)) app.Cpu += v / cores;
            if (perProcess.TryGetValue(pid, out v)) app.Gpu += v;
            if (reads.TryGetValue(m.Key, out v)) app.Reads += v;
            if (writes.TryGetValue(m.Key, out v)) app.Writes += v;
        }
        var list = new List<App>(apps.Values);
        var chosen = new List<App>();
        Pick(list, chosen, delegate(App a, App b) { return b.Cpu.CompareTo(a.Cpu); });
        Pick(list, chosen, delegate(App a, App b) { return b.Memory.CompareTo(a.Memory); });
        Pick(list, chosen, delegate(App a, App b) { return b.Gpu.CompareTo(a.Gpu); });
        Pick(list, chosen, delegate(App a, App b) { return (b.Reads + b.Writes).CompareTo(a.Reads + a.Writes); });
        o.Append(",\"apps\":[");
        for (int i = 0; i < chosen.Count; i++)
        {
            var a = chosen[i];
            o.Append(i > 0 ? "," : "").Append("{\"id\":").Append(S(a.Process)).Append(",\"name\":").Append(S(FriendlyName(a.Process, a.Pids)));
            o.Append(",\"count\":").Append(a.Pids.Count).Append(",\"cpu\":").Append(N(Math.Min(100, a.Cpu), 1));
            o.Append(",\"mem\":").Append(N(a.Memory, 0)).Append(",\"gpu\":").Append(N(Math.Min(100, a.Gpu), 1));
            o.Append(",\"read\":").Append(N(a.Reads, 0)).Append(",\"write\":").Append(N(a.Writes, 0)).Append("}");
        }
        o.Append("]");
    }

    static void Pick(List<App> all, List<App> chosen, Comparison<App> order)
    {
        all.Sort(order);
        for (int i = 0; i < all.Count && i < 12; i++) if (!chosen.Contains(all[i])) chosen.Add(all[i]);
    }
}
'@

# ---- Things that do not change while running: names, sizes, core types ------
$cpu = Get-CimInstance Win32_Processor | Select-Object -First 1
$system = Get-CimInstance Win32_ComputerSystem
$modules = @(Get-CimInstance Win32_PhysicalMemory)
$drive = $env:SystemDrive.TrimEnd(':')
$disk = 0; $diskModel = ''
try {
    $disk = [int](Get-Partition -DriveLetter $drive).DiskNumber
    $diskModel = [string](Get-CimInstance Win32_DiskDrive -Filter "Index=$disk").Model
} catch { }
$adapters = @{}
Get-ChildItem 'HKLM:\SOFTWARE\Microsoft\DirectX' -ErrorAction SilentlyContinue | ForEach-Object {
    $p = Get-ItemProperty $_.PSPath
    if ($p.Description -and $null -ne $p.AdapterLuid) {
        $id = [uint64]$p.AdapterLuid
        $adapters[('0x{0:x8}_0x{1:x8}' -f ($id -shr 32), ($id -band 0xFFFFFFFFL))] = [string]$p.Description
    }
}
$accent = (Get-ItemProperty 'HKCU:\SOFTWARE\Microsoft\Windows\DWM' -ErrorAction SilentlyContinue).AccentColor
$info = [ordered]@{
    info     = $true
    pc       = $env:COMPUTERNAME
    board    = ('{0} {1}' -f $system.Manufacturer, $system.Model).Trim()
    cpu      = ($cpu.Name -replace '\((R|TM)\)', '' -replace '\s+', ' ').Trim()
    coreType = [Collector]::CoreClasses()
    ramMts   = [int]($modules | Measure-Object ConfiguredClockSpeed -Maximum).Maximum
    ramSticks = $modules.Count
    disk     = $diskModel
    adapters = $adapters
    accent   = if ($null -ne $accent) { '{0:x8}' -f [uint32]([int64]$accent -band 0xFFFFFFFFL) } else { $null }
}
[Console]::Out.WriteLine((ConvertTo-Json $info -Compress -Depth 4))
[Console]::Out.Flush()

[Collector]::Run($disk, $drive)
