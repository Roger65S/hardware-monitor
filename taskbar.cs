// Shared by the usage strip (strip.cs) and the App Bar (Tools/App Bar).
// Keeps a small see-through window in the empty left part of the Windows
// taskbar, and gives it the taskbar's own colours. Windows has no way to add
// things to its taskbar, so this only sits on top of it and never changes it.
using System;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows;
using System.Windows.Automation;
using System.Windows.Controls;
using System.Windows.Interop;
using System.Windows.Markup;
using System.Windows.Media;
using System.Windows.Threading;
using Microsoft.Win32;

public static class Native
{
    [StructLayout(LayoutKind.Sequential)] public struct Rect { public int Left, Top, Right, Bottom; }
    [StructLayout(LayoutKind.Sequential)] public struct Point { public int X, Y; }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindowW(string cls, string title);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr h, out Rect r);
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] public static extern bool AllowSetForegroundWindow(int pid);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
    [DllImport("user32.dll")] public static extern IntPtr WindowFromPoint(Point p);
    [DllImport("user32.dll")] public static extern IntPtr GetAncestor(IntPtr h, uint which);
    [DllImport("user32.dll")] public static extern IntPtr GetWindow(IntPtr h, uint which);
    [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int w, int height, uint flags);
    [DllImport("user32.dll", EntryPoint = "GetWindowLongPtrW")] public static extern IntPtr GetWindowLongPtr(IntPtr h, int i);
    [DllImport("user32.dll", EntryPoint = "SetWindowLongPtrW")] public static extern IntPtr SetWindowLongPtr(IntPtr h, int i, IntPtr v);
}

public class TaskbarSpot
{
    const uint NOSIZE = 1, NOMOVE = 2, NOACTIVATE = 0x10;
    readonly Window window;
    readonly string afterTitle;
    readonly DispatcherTimer timer;
    IntPtr handle;
    double freeLeft = 170, freeRight = 900; // in taskbar pixels, measured below
    bool wanted, shown;

    public const double StripWidth = 368;
    public static bool Dark;
    public event Action LookChanged;
    public event Action RoomChanged;
    // The free width of the taskbar from this window's left edge, in window units.
    public double Room { get; private set; }

    // afterTitle: the usage strip's title, to sit to the right of it.
    public TaskbarSpot(Window window, string afterTitle)
    {
        this.window = window;
        this.afterTitle = afterTitle;
        window.WindowStyle = WindowStyle.None;
        window.AllowsTransparency = true;
        window.Background = Brushes.Transparent;
        window.ResizeMode = ResizeMode.NoResize;
        window.ShowInTaskbar = false;
        window.ShowActivated = false;
        window.Topmost = true;
        window.UseLayoutRounding = true;
        window.FontFamily = new FontFamily("Segoe UI Variable Text, Segoe UI");
        window.FontSize = 12;
        TextOptions.SetTextFormattingMode(window, TextFormattingMode.Display);
        window.SourceInitialized += delegate
        {
            handle = new WindowInteropHelper(window).Handle;
            // Never take the focus, and stay out of Alt+Tab.
            Native.SetWindowLongPtr(handle, -20, new IntPtr(Native.GetWindowLongPtr(handle, -20).ToInt64() | 0x08000000L | 0x80L));
        };
        ReadLook();
        new Thread(MeasureTaskbar) { IsBackground = true, Priority = ThreadPriority.BelowNormal }.Start();
        timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(400) };
        timer.Tick += delegate { Place(); };
        timer.Start();
    }

    public bool Wanted { get { return wanted; } set { wanted = value; Place(); } }

    // The weather button and Start both move, so look again every few seconds.
    void MeasureTaskbar()
    {
        while (true)
        {
            try
            {
                IntPtr bar = Native.FindWindowW("Shell_TrayWnd", null);
                Native.Rect r;
                if (bar != IntPtr.Zero && Native.GetWindowRect(bar, out r))
                {
                    AutomationElement root = AutomationElement.FromHandle(bar);
                    double left = 12, right = (r.Right - r.Left) / 2.0;
                    AutomationElement widgets = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "WidgetsButton"));
                    AutomationElement start = root.FindFirst(TreeScope.Descendants, new PropertyCondition(AutomationElement.AutomationIdProperty, "StartButton"));
                    if (widgets != null) { System.Windows.Rect b = widgets.Current.BoundingRectangle; if (!b.IsEmpty && b.Left - r.Left < 400) left = b.Right - r.Left + 10; }
                    if (start != null) { System.Windows.Rect b = start.Current.BoundingRectangle; if (!b.IsEmpty) right = b.Left - r.Left - 10; }
                    freeLeft = left; freeRight = right;
                }
            }
            catch (Exception) { } // Windows is restarting its taskbar: try again
            Thread.Sleep(5000);
        }
    }

    void Place()
    {
        ReadLook();
        IntPtr bar = Native.FindWindowW("Shell_TrayWnd", null);
        Native.Rect r;
        bool show = wanted && bar != IntPtr.Zero && Native.IsWindowVisible(bar) && Native.GetWindowRect(bar, out r) && OnScreen(bar, r);
        if (!show) { if (shown) { shown = false; window.Hide(); } return; }
        Native.GetWindowRect(bar, out r);

        double scale = 1;
        PresentationSource source = PresentationSource.FromVisual(window);
        if (source != null && source.CompositionTarget != null) scale = source.CompositionTarget.TransformToDevice.M11;
        double left = freeLeft;
        if (afterTitle != null)
        {
            IntPtr other = Native.FindWindowW(null, afterTitle);
            // Its place is kept even while it is hidden, so nothing jumps sideways.
            if (other != IntPtr.Zero) left += (StripWidth + 14) * scale;
        }
        double room = Math.Max(0, (freeRight - left) / scale);
        if (Math.Abs(room - Room) > 1) { Room = room; if (RoomChanged != null) RoomChanged(); }
        double x = (r.Left + left) / scale, y = r.Top / scale, height = (r.Bottom - r.Top) / scale;
        if (Math.Abs(window.Left - x) > .5 || Double.IsNaN(window.Left)) window.Left = x;
        if (Math.Abs(window.Top - y) > .5 || Double.IsNaN(window.Top)) window.Top = y;
        if (Math.Abs(window.Height - height) > .5 || Double.IsNaN(window.Height)) window.Height = height;
        if (!shown) { shown = true; window.Show(); }
        // Clicking the taskbar brings it in front, so step back on top of it.
        for (IntPtr above = Native.GetWindow(handle, 3); above != IntPtr.Zero; above = Native.GetWindow(above, 3))
            if (above == bar) { Native.SetWindowPos(handle, new IntPtr(-1), 0, 0, 0, 0, NOSIZE | NOMOVE | NOACTIVATE); break; }
    }

    // False while a full-screen game or video covers the taskbar.
    static bool OnScreen(IntPtr bar, Native.Rect r)
    {
        Native.Point corner; corner.X = r.Left + 3; corner.Y = (r.Top + r.Bottom) / 2;
        return Native.GetAncestor(Native.WindowFromPoint(corner), 2) == bar;
    }

    void ReadLook()
    {
        object light = Registry.GetValue(@"HKEY_CURRENT_USER\Software\Microsoft\Windows\CurrentVersion\Themes\Personalize", "SystemUsesLightTheme", 0);
        bool dark = !(light is int) || (int)light == 0;
        if (dark == Dark) return;
        Dark = dark;
        if (LookChanged != null) LookChanged();
    }

    // ---- Colours and the right-click menu, matched to Windows 11 -----------
    public static Brush Color(string light, string dark)
    {
        var b = (SolidColorBrush)new BrushConverter().ConvertFromString(Dark ? dark : light);
        b.Freeze();
        return b;
    }
    public static Brush Ink { get { return Color("#1B1B1B", "#FFFFFF"); } }
    public static Brush Hover { get { return Color("#A6FFFFFF", "#18FFFFFF"); } }

    // A button that looks like nothing until the pointer is on it, as on the taskbar.
    public static Button FlatButton(object content, Thickness padding)
    {
        var b = new Button { Content = content, Padding = padding, Focusable = false, Background = Color("#01FFFFFF", "#01FFFFFF") };
        b.Template = (ControlTemplate)XamlReader.Parse(@"<ControlTemplate xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' TargetType='Button'>
          <Border Background='{TemplateBinding Background}' Padding='{TemplateBinding Padding}' CornerRadius='5'><ContentPresenter VerticalAlignment='Center' HorizontalAlignment='Center'/></Border></ControlTemplate>");
        b.MouseEnter += delegate { b.Background = Hover; };
        b.MouseLeave += delegate { b.Background = Color("#01FFFFFF", "#01FFFFFF"); };
        return b;
    }

    // Opens a menu above something in this window. It needs the focus to know when to close.
    public void Open(ContextMenu menu, UIElement target)
    {
        menu.PlacementTarget = target;
        menu.Placement = System.Windows.Controls.Primitives.PlacementMode.Top;
        Native.SetForegroundWindow(handle);
        menu.IsOpen = true;
    }

    public static ContextMenu Menu(params object[] labelsAndActions)
    {
        var menu = (ContextMenu)XamlReader.Parse(@"<ContextMenu xmlns='http://schemas.microsoft.com/winfx/2006/xaml/presentation' xmlns:x='http://schemas.microsoft.com/winfx/2006/xaml'
            FontFamily='Segoe UI Variable Text, Segoe UI' FontSize='13' HasDropShadow='False'>
          <ContextMenu.Template><ControlTemplate TargetType='ContextMenu'>
            <Border Background='{TemplateBinding Background}' BorderBrush='{TemplateBinding BorderBrush}' BorderThickness='1' CornerRadius='8' Padding='4' Margin='6'>
              <Border.Effect><DropShadowEffect BlurRadius='10' ShadowDepth='2' Opacity='.25'/></Border.Effect>
              <ItemsPresenter/></Border></ControlTemplate></ContextMenu.Template>
          <ContextMenu.ItemContainerStyle><Style TargetType='MenuItem'><Setter Property='Template'><Setter.Value><ControlTemplate TargetType='MenuItem'>
            <Border x:Name='b' CornerRadius='4' Padding='12,7,28,7' Background='Transparent'><ContentPresenter ContentSource='Header'/></Border>
            <ControlTemplate.Triggers><Trigger Property='IsHighlighted' Value='True'><Setter TargetName='b' Property='Background' Value='#1C808080'/></Trigger></ControlTemplate.Triggers>
          </ControlTemplate></Setter.Value></Setter></Style></ContextMenu.ItemContainerStyle></ContextMenu>");
        menu.Background = Color("#F9F9F9", "#2C2C2C");
        menu.BorderBrush = Color("#D8D8D8", "#454545");
        menu.Foreground = Ink;
        for (int i = 0; i < labelsAndActions.Length; i += 2)
        {
            var action = (Action)labelsAndActions[i + 1];
            var item = new MenuItem { Header = labelsAndActions[i] };
            item.Click += delegate { action(); };
            menu.Items.Add(item);
        }
        return menu;
    }
}
