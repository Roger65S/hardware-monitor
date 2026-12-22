// Reads and changes the graphics card's speed offsets and power limit, through the
// library NVIDIA installs with its driver (nvml.dll).
//   tune read                    what it is now and what is allowed, as one line of JSON
//   tune start <pipe> <token>    asks Windows for permission, then runs "serve" with it
//   tune serve <pipe> <token>    takes orders from tuning.mjs until that closes
// Changes are always tried first. Unless they are kept, they go back by themselves,
// even if the monitor crashes. Restarting the PC always brings back normal speed.
using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.IO.Pipes;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

[assembly: AssemblyTitle("Hardware Monitor graphics tuning")]

static class Tune
{
    [StructLayout(LayoutKind.Sequential)] struct Offset { public uint Version; public int Type, State, Value, Min, Max; }
    const string NVML = "nvml.dll";
    [DllImport(NVML)] static extern int nvmlInit_v2();
    [DllImport(NVML)] static extern int nvmlDeviceGetHandleByIndex_v2(uint i, out IntPtr card);
    [DllImport(NVML)] static extern int nvmlDeviceGetClockOffsets(IntPtr card, ref Offset o);
    [DllImport(NVML)] static extern int nvmlDeviceSetClockOffsets(IntPtr card, ref Offset o);
    [DllImport(NVML)] static extern int nvmlDeviceGetPowerManagementLimit(IntPtr card, out uint milliwatts);
    [DllImport(NVML)] static extern int nvmlDeviceGetPowerManagementDefaultLimit(IntPtr card, out uint milliwatts);
    [DllImport(NVML)] static extern int nvmlDeviceGetPowerManagementLimitConstraints(IntPtr card, out uint min, out uint max);
    [DllImport(NVML)] static extern int nvmlDeviceSetPowerManagementLimit(IntPtr card, uint milliwatts);
    [DllImport(NVML)] static extern IntPtr nvmlErrorString(int e);

    const int CORE = 0, MEMORY = 2;
    // Tighter than the driver's own range, which goes far past anything that works.
    const int CORE_MIN = -300, CORE_MAX = 500, MEMORY_MIN = -1000, MEMORY_MAX = 3000;
    static IntPtr card;

    class Settings { public int Core, Memory, Power; } // MHz, MHz, watts

    static void Check(int e) { if (e != 0) throw new Exception(Marshal.PtrToStringAnsi(nvmlErrorString(e)) + " (" + e + ")"); }
    static Offset Look(int type) { var o = new Offset { Version = 24u | (1u << 24), Type = type, State = 0 }; Check(nvmlDeviceGetClockOffsets(card, ref o)); return o; }
    static Settings Now() { uint w; Check(nvmlDeviceGetPowerManagementLimit(card, out w)); return new Settings { Core = Look(CORE).Value, Memory = Look(MEMORY).Value, Power = (int)(w / 1000) }; }
    static int Normal() { uint w; Check(nvmlDeviceGetPowerManagementDefaultLimit(card, out w)); return (int)(w / 1000); }
    static int Clamp(int v, int min, int max) { return Math.Max(min, Math.Min(max, v)); }

    static void Set(Settings s)
    {
        Settings now = Now();
        uint least, most;
        Check(nvmlDeviceGetPowerManagementLimitConstraints(card, out least, out most));
        int power = Clamp(s.Power, (int)(least / 1000), (int)(most / 1000));
        if (power != now.Power) Check(nvmlDeviceSetPowerManagementLimit(card, (uint)power * 1000));
        SetOffset(CORE, Clamp(s.Core, CORE_MIN, CORE_MAX), now.Core);
        SetOffset(MEMORY, Clamp(s.Memory, MEMORY_MIN, MEMORY_MAX), now.Memory);
    }
    static void SetOffset(int type, int value, int now)
    {
        if (value == now) return;
        Offset o = Look(type);
        o.Value = Clamp(value, o.Min, o.Max);
        Check(nvmlDeviceSetClockOffsets(card, ref o));
    }

    static string Json(string error)
    {
        try
        {
            Settings n = Now(); Offset c = Look(CORE), m = Look(MEMORY); uint least, most;
            Check(nvmlDeviceGetPowerManagementLimitConstraints(card, out least, out most));
            return String.Format(CultureInfo.InvariantCulture, "{{\"now\":{{\"core\":{0},\"mem\":{1},\"power\":{2}}},\"normal\":{{\"core\":0,\"mem\":0,\"power\":{3}}},\"limits\":{{\"core\":[{4},{5}],\"mem\":[{6},{7}],\"power\":[{8},{9}]}}{10}}}",
                n.Core, n.Memory, n.Power, Normal(), Math.Max(c.Min, CORE_MIN), Math.Min(c.Max, CORE_MAX), Math.Max(m.Min, MEMORY_MIN), Math.Min(m.Max, MEMORY_MAX), least / 1000, most / 1000, error == null ? "" : ",\"error\":\"" + error.Replace("\\", " ").Replace("\"", "'") + "\"");
        }
        catch (Exception e) { return "{\"error\":\"" + (error ?? e.Message).Replace("\\", " ").Replace("\"", "'") + "\"}"; }
    }

    static int Main(string[] args)
    {
        if (args.Length > 0 && args[0] == "start")
        {
            try { Process.Start(new ProcessStartInfo(Assembly.GetExecutingAssembly().Location, "serve " + args[1] + " " + args[2]) { Verb = "runas", UseShellExecute = true, WindowStyle = ProcessWindowStyle.Hidden }); return 0; }
            catch (Win32Exception e) { return e.NativeErrorCode == 1223 ? 5 : 6; } // 1223: the person chose No
        }
        using (var output = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true })
        {
            try { Check(nvmlInit_v2()); Check(nvmlDeviceGetHandleByIndex_v2(0, out card)); }
            catch (Exception e) { output.WriteLine("{\"error\":\"" + (e is DllNotFoundException || e is EntryPointNotFoundException ? "This needs an NVIDIA card with a recent driver." : e.Message) + "\"}"); return 1; }
            if (args.Length == 0 || args[0] == "read") { output.WriteLine(Json(null)); return 0; }
        }
        if (args[0] == "serve") Serve(args[1], args[2]);
        return 0;
    }

    static void Serve(string name, string token)
    {
        var pipe = new NamedPipeClientStream(".", name, PipeDirection.InOut, PipeOptions.Asynchronous);
        pipe.Connect(8000);
        var reader = new StreamReader(pipe, new UTF8Encoding(false));
        var writer = new StreamWriter(pipe, new UTF8Encoding(false)) { AutoFlush = true };
        writer.WriteLine(token);
        writer.WriteLine(Json(null));

        var gate = new object();
        Settings kept = Now();
        bool trying = false;
        DateTime deadline = DateTime.MaxValue;
        // While something is being tried, the monitor must say "hold" every few seconds.
        var watch = new Timer(delegate
        {
            lock (gate)
            {
                if (!trying || DateTime.UtcNow < deadline) return;
                trying = false;
                string problem = null;
                try { Set(kept); } catch (Exception e) { problem = e.Message; }
                try { writer.WriteLine(Json(problem ?? "Went back to the last settings.")); } catch (Exception) { }
            }
        }, null, 500, 500);
        try
        {
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                string[] f = line.Split(' ');
                lock (gate)
                {
                    string problem = null;
                    if (f[0] == "hold") { deadline = DateTime.UtcNow.AddSeconds(6); continue; }
                    try
                    {
                        if (f[0] == "try")
                        {
                            trying = true; deadline = DateTime.UtcNow.AddSeconds(6);
                            Set(new Settings { Core = Int32.Parse(f[1]), Memory = Int32.Parse(f[2]), Power = Int32.Parse(f[3]) });
                        }
                        else if (f[0] == "keep") { kept = Now(); trying = false; }
                        else if (f[0] == "back") { trying = false; Set(kept); }
                        else if (f[0] == "normal") { trying = false; kept = new Settings { Power = Normal() }; Set(kept); }
                    }
                    catch (Exception e) { problem = e.Message; }
                    writer.WriteLine(Json(problem));
                }
            }
        }
        catch (IOException) { }
        lock (gate) { if (trying) { trying = false; try { Set(kept); } catch (Exception) { } } }
        GC.KeepAlive(watch);
    }
}
