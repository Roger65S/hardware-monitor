// The small usage strip on the taskbar, shown while the monitor window is closed.
// server.mjs builds and runs this, sends it one line a second, and is told when
// it is clicked:
//   in:  "show <cpu%> <mem%> <gpu%> <gpu C> <mem used GB> <mem total GB>" , "hide" or "off"
//   out: "open" or "quit"
using System;
using System.Globalization;
using System.IO;
using System.Reflection;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Threading;

[assembly: AssemblyTitle("Hardware Monitor strip")]

class Meter
{
    public readonly Grid View = new Grid { Width = 104, VerticalAlignment = VerticalAlignment.Center, Margin = new Thickness(0, 0, 16, 0) };
    readonly TextBlock name = new TextBlock(), number = new TextBlock { HorizontalAlignment = HorizontalAlignment.Right, FontWeight = FontWeights.SemiBold };
    readonly Border track = new Border { Height = 5, CornerRadius = new CornerRadius(2.5), Margin = new Thickness(0, 4, 0, 0) };
    readonly Border fill = new Border { Height = 5, CornerRadius = new CornerRadius(2.5), Margin = new Thickness(0, 4, 0, 0), HorizontalAlignment = HorizontalAlignment.Left };
    readonly double busy;
    double? value;

    public Meter(string label, double busy)
    {
        this.busy = busy;
        name.Text = label;
        View.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        View.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        Grid.SetRow(track, 1); Grid.SetRow(fill, 1);
        foreach (UIElement e in new UIElement[] { name, number, track, fill }) View.Children.Add(e);
    }

    public void Set(double? v)
    {
        value = v;
        number.Text = v.HasValue ? Math.Round(v.Value) + "%" : "–";
        double part = v.HasValue ? Math.Max(0, Math.Min(100, v.Value)) / 100 : 0;
        fill.Width = part == 0 ? 0 : Math.Max(5, View.Width * part);
        Paint();
    }

    public void Paint()
    {
        name.Foreground = number.Foreground = TaskbarSpot.Ink;
        track.Background = TaskbarSpot.Color("#26000000", "#38FFFFFF");
        fill.Background = value >= 95 ? TaskbarSpot.Color("#C42B1C", "#FF8A80") : value >= busy ? TaskbarSpot.Color("#A85400", "#FFB454") : TaskbarSpot.Color("#0B7F70", "#4FE3CF");
    }
}

static class Strip
{
    const string TITLE = "Hardware Monitor strip";
    static readonly TextWriter output = new StreamWriter(Console.OpenStandardOutput()) { AutoFlush = true };

    static double? Number(string s)
    {
        double v;
        return Double.TryParse(s, NumberStyles.Float, CultureInfo.InvariantCulture, out v) ? (double?)v : null;
    }

    [STAThread]
    static void Main()
    {
        var app = new Application { ShutdownMode = ShutdownMode.OnExplicitShutdown };
        var window = new Window { Title = TITLE, Width = TaskbarSpot.StripWidth };
        var meters = new[] { new Meter("Processor", 80), new Meter("Memory", 85), new Meter("Graphics", 80) };
        var row = new StackPanel { Orientation = Orientation.Horizontal };
        foreach (var m in meters) row.Children.Add(m.View);
        meters[2].View.Margin = new Thickness(0);
        // Nearly invisible rather than transparent, so the gaps can be clicked too.
        Button back = TaskbarSpot.FlatButton(row, new Thickness(12, 0, 12, 0));
        back.Margin = new Thickness(0, 4, 0, 4);
        AutomationProperties.SetName(back, "Hardware usage. Open Hardware Monitor");
        window.Content = back;

        var spot = new TaskbarSpot(window, null);
        new WindowInteropHelper(window).EnsureHandle(); // so App Bar can find it before it is first shown
        spot.LookChanged += delegate { foreach (var m in meters) m.Paint(); };
        var tip = new ToolTip { Placement = System.Windows.Controls.Primitives.PlacementMode.Top, VerticalOffset = -6 };
        back.ToolTip = tip;
        back.Click += delegate { Native.AllowSetForegroundWindow(-1); output.WriteLine("open"); };
        back.MouseRightButtonUp += delegate
        {
            var menu = TaskbarSpot.Menu("Open Hardware Monitor", (Action)delegate { Native.AllowSetForegroundWindow(-1); output.WriteLine("open"); }, "Stop recording and quit", (Action)delegate { output.WriteLine("quit"); });
            spot.Open(menu, back);
        };

        DateTime heard = DateTime.UtcNow;
        var stale = new DispatcherTimer { Interval = TimeSpan.FromSeconds(3) };
        stale.Tick += delegate { back.Opacity = (DateTime.UtcNow - heard).TotalSeconds > 8 ? .45 : 1; };
        stale.Start();

        var input = new Thread(delegate()
        {
            var reader = new StreamReader(Console.OpenStandardInput());
            string line;
            while ((line = reader.ReadLine()) != null)
            {
                string[] f = line.Split(' ');
                app.Dispatcher.BeginInvoke((Action)delegate
                {
                    heard = DateTime.UtcNow;
                    window.Title = f[0] == "off" ? TITLE + " (off)" : TITLE; // off: App Bar can use the space
                    if (f[0] != "show" || f.Length < 8) { spot.Wanted = false; return; }
                    for (int i = 0; i < 3; i++) meters[i].Set(Number(f[i + 1]));
                    double? heat = Number(f[4]);
                    tip.Content = "Memory: " + f[5] + " of " + f[6] + " GB" + (heat.HasValue ? "\nGraphics card: " + heat + " °" + f[7] : "") + "\nClick to open Hardware Monitor";
                    back.Opacity = 1;
                    spot.Wanted = true;
                });
            }
            app.Dispatcher.BeginInvoke((Action)app.Shutdown); // the monitor has gone
        });
        input.IsBackground = true;
        input.Start();
        app.Run();
    }
}
