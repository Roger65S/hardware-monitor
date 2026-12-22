// Hardware Monitor's own window: the page from server.mjs with no browser title
// bar. The page's glass header is the title bar (app-region in app.css), and its
// buttons ask this window to minimize, maximize or close. Built by build.mjs.
using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;
using System.Windows.Forms;
using Microsoft.Web.WebView2.Core;

[assembly: AssemblyTitle("Hardware Monitor")]

class MonitorWindow : Form
{
    static string port = "5220";
    static string PAGE { get { return "http://127.0.0.1:" + port + "/"; } }
    [StructLayout(LayoutKind.Sequential)] struct Rect { public int Left, Top, Right, Bottom; }
    [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
    [DllImport("user32.dll")] static extern int GetSystemMetrics(int what);
    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindowAsync(IntPtr h, int how);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ReleaseCapture();
    [DllImport("user32.dll")] static extern IntPtr SendMessageW(IntPtr h, int what, IntPtr w, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern IntPtr FindWindowW(string cls, string title);
    [DllImport("dwmapi.dll")] static extern int DwmSetWindowAttribute(IntPtr h, int what, ref int value, int size);
    [DllImport("shell32.dll", CharSet = CharSet.Unicode)] static extern int SetCurrentProcessExplicitAppUserModelID(string id);

    static readonly Color Deep = Color.FromArgb(7, 29, 31);
    readonly string folder, placeFile;
    CoreWebView2Controller view;
    DateTime startedAt = DateTime.MinValue;

    MonitorWindow(string folder)
    {
        this.folder = folder;
        placeFile = Path.Combine(folder, "window.txt");
        Text = NameFor(port);
        BackColor = Deep;
        Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        MinimumSize = new Size(720, 480);
        StartPosition = FormStartPosition.Manual;
        Rectangle area = Screen.PrimaryScreen.WorkingArea;
        var size = new Size(Math.Min(1760, area.Width - 60), Math.Min(1180, area.Height - 40));
        Bounds = new Rectangle(area.Left + (area.Width - size.Width) / 2, area.Top + (area.Height - size.Height) / 2, size.Width, size.Height);
        try
        {
            int[] p = File.ReadAllText(placeFile).Split(' ').Select(Int32.Parse).ToArray();
            var last = new Rectangle(p[0], p[1], p[2], p[3]);
            // Only if its top edge is still on a screen, so it can always be reached.
            if (last.Width >= 720 && last.Height >= 480 && Screen.AllScreens.Any(s => s.WorkingArea.Contains(last.Left + last.Width / 2, last.Top + 20))) Bounds = last;
            if (p[4] == 1) WindowState = FormWindowState.Maximized;
        }
        catch (Exception) { }
        // A test copy stays off screen and takes no focus.
        if (port != "5220") { Location = new Point(-6000, 0); ShowInTaskbar = false; }
    }
    protected override bool ShowWithoutActivation { get { return port != "5220"; } }

    protected override void OnHandleCreated(EventArgs e)
    {
        base.OnHandleCreated(e);
        int dark = 1, border = ColorTranslator.ToWin32(Color.FromArgb(38, 74, 77));
        DwmSetWindowAttribute(Handle, 20, ref dark, 4);
        DwmSetWindowAttribute(Handle, 34, ref border, 4);
    }

    protected override void WndProc(ref Message m)
    {
        // Keep the normal edges, shadow and snapping, but give the title bar's space to the page.
        if (m.Msg == 0x83 && m.WParam != IntPtr.Zero)
        {
            int top = ((Rect)Marshal.PtrToStructure(m.LParam, typeof(Rect))).Top;
            base.WndProc(ref m);
            var r = (Rect)Marshal.PtrToStructure(m.LParam, typeof(Rect));
            r.Top = IsZoomed(Handle) ? top + GetSystemMetrics(33) + GetSystemMetrics(92) : top;
            Marshal.StructureToPtr(r, m.LParam, false);
            return;
        }
        base.WndProc(ref m);
    }

    protected override async void OnLoad(EventArgs e)
    {
        base.OnLoad(e);
        try
        {
            CoreWebView2Environment environment = await CoreWebView2Environment.CreateAsync(null, Path.Combine(folder, "window-data"), null);
            view = await environment.CreateCoreWebView2ControllerAsync(Handle);
            view.DefaultBackgroundColor = Deep;
            Fit();
            CoreWebView2Settings s = view.CoreWebView2.Settings;
            s.AreDefaultContextMenusEnabled = false;
            s.AreDevToolsEnabled = false;
            s.IsStatusBarEnabled = false;
            s.IsNonClientRegionSupportEnabled = true; // lets the page's header drag the window
            view.CoreWebView2.NavigationStarting += delegate(object o, CoreWebView2NavigationStartingEventArgs a) { if (!a.Uri.StartsWith(PAGE)) a.Cancel = true; };
            view.CoreWebView2.NewWindowRequested += delegate(object o, CoreWebView2NewWindowRequestedEventArgs a) { a.Handled = true; };
            view.CoreWebView2.ProcessFailed += delegate(object o, CoreWebView2ProcessFailedEventArgs a) { if (a.ProcessFailedKind == CoreWebView2ProcessFailedKind.RenderProcessExited) view.CoreWebView2.Reload(); };
            view.CoreWebView2.WebMessageReceived += delegate(object o, CoreWebView2WebMessageReceivedEventArgs a)
            {
                string what = a.TryGetWebMessageAsString();
                if (what == "minimize") WindowState = FormWindowState.Minimized;
                else if (what == "maximize") WindowState = WindowState == FormWindowState.Maximized ? FormWindowState.Normal : FormWindowState.Maximized;
                else if (what == "close") Close();
                else if (what == "ready") TellSize();
                else if (what == "lost") StartReadings();
                else if (what == "top" && WindowState == FormWindowState.Normal) { ReleaseCapture(); SendMessageW(Handle, 0xA1, new IntPtr(12), IntPtr.Zero); } // drag the top edge
            };
            view.CoreWebView2.NavigationCompleted += async delegate(object o, CoreWebView2NavigationCompletedEventArgs a)
            {
                if (a.IsSuccess) return;
                StartReadings();
                await Task.Delay(700);
                if (view != null) view.CoreWebView2.Navigate(PAGE);
            };
            view.CoreWebView2.Navigate(PAGE);
            view.MoveFocus(CoreWebView2MoveFocusReason.Programmatic);
        }
        catch (Exception problem)
        {
            File.WriteAllText(Path.Combine(folder, "window-error.log"), problem.ToString());
            Environment.Exit(3); // launch.mjs opens it in Edge instead
        }
    }

    // launch.mjs leaves a note of how to start the readings. Starting them twice is harmless.
    void StartReadings()
    {
        if (DateTime.Now - startedAt < TimeSpan.FromSeconds(15)) return;
        startedAt = DateTime.Now;
        try
        {
            string[] how = File.ReadAllLines(Path.Combine(folder, "server.txt"));
            Process.Start(new ProcessStartInfo(how[0], "\"" + how[1] + "\"") { UseShellExecute = false, CreateNoWindow = true });
        }
        catch (Exception) { }
    }

    void Fit() { if (view != null && WindowState != FormWindowState.Minimized) view.Bounds = ClientRectangle; }
    void TellSize() { if (view != null && view.CoreWebView2 != null) view.CoreWebView2.PostWebMessageAsString(WindowState == FormWindowState.Maximized ? "maximized" : "normal"); }
    protected override void OnResize(EventArgs e)
    {
        base.OnResize(e);
        Fit();
        TellSize();
        if (view != null) view.IsVisible = WindowState != FormWindowState.Minimized;
    }
    protected override void OnMove(EventArgs e) { base.OnMove(e); if (view != null) view.NotifyParentWindowPositionChanged(); }
    protected override void OnActivated(EventArgs e) { base.OnActivated(e); if (view != null) view.MoveFocus(CoreWebView2MoveFocusReason.Programmatic); }
    protected override void OnFormClosing(FormClosingEventArgs e)
    {
        Rectangle b = WindowState == FormWindowState.Normal ? Bounds : RestoreBounds;
        try { File.WriteAllText(placeFile, String.Join(" ", b.Left, b.Top, b.Width, b.Height, WindowState == FormWindowState.Maximized ? 1 : 0)); } catch (IOException) { }
        base.OnFormClosing(e);
        if (view != null) { view.Close(); view = null; }
    }

    static string NameFor(string port) { return port == "5220" ? "Hardware Monitor" : "Hardware Monitor test"; }

    [STAThread]
    static void Main(string[] args) // a port, for a test copy of the server
    {
        bool first;
        if (args.Length > 0) port = Int32.Parse(args[0]).ToString();
        using (new Mutex(true, "Local\\HardwareMonitor.Window." + port, out first))
        {
            if (!first)
            {
                // Already open: bring it forward.
                IntPtr h = FindWindowW(null, NameFor(port));
                if (h != IntPtr.Zero) { if (IsIconic(h)) ShowWindowAsync(h, 9); SetForegroundWindow(h); }
                return;
            }
            SetProcessDPIAware();
            SetCurrentProcessExplicitAppUserModelID("HardwareMonitor");
            Application.EnableVisualStyles();
            Application.Run(new MonitorWindow(AppDomain.CurrentDomain.BaseDirectory));
        }
    }
}
