# Lists what is inside this PC, once, as JSON for the Specs window.
# Started by server.mjs the first time Specs is opened. Needs no administrator
# rights, changes nothing, and leaves out serial numbers.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false

Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
public static class Specs
{
    [DllImport("kernel32.dll")] public static extern bool IsProcessorFeaturePresent(uint feature);
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Device
    {
        public int Size;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Text;
        public int State;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Id;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 128)] public string Key;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    struct Mode
    {
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Name;
        public short Spec, Driver, Size, Extra; public int Fields, X, Y, Turn, Fixed;
        public short Color, Duplex, YRes, TT, Collate;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 32)] public string Form;
        public short LogPixels; public int Bits, Width, Height, Flags, Hz, A, B, C, D, E, F, G, H;
    }
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplayDevicesW(string name, uint i, ref Device d, uint flags);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern bool EnumDisplaySettingsW(string name, int mode, ref Mode m);
    // One line per screen: hardware id, width, height, refresh rate, main screen or not.
    public static string[] Screens()
    {
        var found = new List<string>();
        for (uint i = 0; ; i++)
        {
            var card = new Device(); card.Size = Marshal.SizeOf(card);
            if (!EnumDisplayDevicesW(null, i, ref card, 0)) break;
            if ((card.State & 1) == 0) continue;
            var screen = new Device(); screen.Size = Marshal.SizeOf(screen);
            EnumDisplayDevicesW(card.Name, 0, ref screen, 0);
            var mode = new Mode(); mode.Size = (short)Marshal.SizeOf(mode);
            if (!EnumDisplaySettingsW(card.Name, -1, ref mode)) continue;
            var id = (screen.Id ?? "").Split('\\');
            found.Add((id.Length > 1 ? id[1] : "") + "|" + mode.Width + "|" + mode.Height + "|" + mode.Hz + "|" + ((card.State & 4) != 0));
        }
        return found.ToArray();
    }
}
'@

$sections = New-Object System.Collections.ArrayList
function Add-Section([string]$title, [string]$name, [object[]]$rows) {
    $kept = @($rows | Where-Object { $_ } | ForEach-Object { , @([string]$_[0], $(if ("$($_[1])".Trim()) { "$($_[1])".Trim() } else { $null })) })
    [void]$sections.Add([ordered]@{ title = $title; name = ($name -replace '\((R|TM)\)', '' -replace '\s+', ' ').Trim(); rows = $kept })
}
function Format-Size([double]$bytes) {
    if ($bytes -ge 1TB) { '{0:0.##} TB' -f ($bytes / 1TB) } elseif ($bytes -ge 1GB) { '{0:0.#} GB' -f ($bytes / 1GB) } else { '{0:0} MB' -f ($bytes / 1MB) }
}
function Get-Link([string]$id) {
    # How a card or drive is plugged in: PCI Express generation and lanes, now and at best.
    $p = @{}
    Get-PnpDeviceProperty -InstanceId $id -KeyName 'DEVPKEY_PciDevice_CurrentLinkSpeed', 'DEVPKEY_PciDevice_CurrentLinkWidth', 'DEVPKEY_PciDevice_MaxLinkSpeed', 'DEVPKEY_PciDevice_MaxLinkWidth' |
        Where-Object { $_.Type -ne 'Empty' } | ForEach-Object { $p[($_.KeyName -split '_')[-1]] = $_.Data }
    if (-not $p.CurrentLinkWidth) { return $null }
    $now = "PCIe $($p.CurrentLinkSpeed).0 x$($p.CurrentLinkWidth)"
    $best = "PCIe $($p.MaxLinkSpeed).0 x$($p.MaxLinkWidth)"
    if ($now -eq $best) { $now } else { "$now, can do $best" }
}
$pnp = @(Get-CimInstance Win32_PnPEntity | Where-Object { $_.Present })

# ---- Processor
$c = Get-CimInstance Win32_Processor | Select-Object -First 1
$features = @()
if ([Specs]::IsProcessorFeaturePresent(38)) { $features += 'SSE4.2' }
if ([Specs]::IsProcessorFeaturePresent(39)) { $features += 'AVX' }
if ([Specs]::IsProcessorFeaturePresent(40)) { $features += 'AVX2' }
if ([Specs]::IsProcessorFeaturePresent(41)) { $features += 'AVX-512' }
$npu = $pnp | Where-Object { $_.PNPClass -eq 'ComputeAccelerator' } | Select-Object -First 1
$os = Get-CimInstance Win32_OperatingSystem
$system = Get-CimInstance Win32_ComputerSystem
$virtual = $(if ($system.HypervisorPresent -or $c.VirtualizationFirmwareEnabled) { 'On' } else { 'Off' })
Add-Section 'Processor' $c.Name @(
    @('Cores', $c.NumberOfCores),
    @('Threads', $c.NumberOfLogicalProcessors),
    @('Base speed', ('{0:0.0} GHz' -f ($c.MaxClockSpeed / 1000))),
    @('Level 2 cache', $(if ($c.L2CacheSize) { '{0:0.#} MB' -f ($c.L2CacheSize / 1024) })),
    @('Level 3 cache', $(if ($c.L3CacheSize) { '{0:0.#} MB' -f ($c.L3CacheSize / 1024) })),
    $(if ($c.SocketDesignation -match '\d') { , @('Socket', $c.SocketDesignation) }),
    @('Instructions', ($features -join ', ')),
    @('Virtualization', $virtual),
    @('AI processor', $(if ($npu) { $npu.Name -replace '\((R|TM)\)', '' } else { 'None found' }))
)

# ---- Graphics
$cards = @(Get-CimInstance Win32_VideoController | Sort-Object { $_.Name -notmatch 'NVIDIA|Radeon RX' })
$smi = $null
$ask = 'name,vbios_version,driver_version,memory.total,clocks.max.graphics,clocks.max.memory,power.default_limit,power.max_limit,pcie.link.gen.max,pcie.link.width.max'
$smi = & nvidia-smi "--query-gpu=$ask" --format=csv,noheader,nounits 2>$null | Select-Object -First 1
$long = if ($smi) { (& nvidia-smi -q 2>$null) -join "`n" }
foreach ($v in $cards) {
    if ($v.Name -match 'Basic|Remote|Virtual|Meta|Parsec') { continue }
    if ($v.Name -match 'NVIDIA' -and $smi) {
        $f = $smi -split '\s*,\s*'
        $family = if ($long -match 'Product Architecture\s*:\s*(.+)') { $Matches[1].Trim() }
        $cuda = if ($long -match 'CUDA Version\s*:\s*([\d.]+)') { $Matches[1] }
        Add-Section 'Graphics card' ($f[0] -replace '^NVIDIA ', '') @(
            @('Memory', ('{0:0} GB' -f ([double]$f[3] / 1024))),
            @('Highest core clock', ('{0:N0} MHz' -f [double]$f[4])),
            @('Highest memory clock', ('{0:N0} MHz' -f [double]$f[5])),
            @('Power limit', ('{0:0} W, up to {1:0} W' -f [double]$f[6], [double]$f[7])),
            @('Slot', "PCIe $($f[8]).0 x$($f[9])"),
            @('Chip family', $family),
            @('CUDA', $cuda),
            @('Driver', $f[2]),
            @('Card firmware', $f[1])
        )
    } else {
        Add-Section 'Graphics, built in' $v.Name @(
            @('Driver', $v.DriverVersion),
            @('In use', $(if ($v.CurrentHorizontalResolution) { 'Yes, a screen is connected' } else { 'No screen connected' }))
        )
    }
}

# ---- Memory
$sticks = @(Get-CimInstance Win32_PhysicalMemory)
$array = Get-CimInstance Win32_PhysicalMemoryArray | Select-Object -First 1
$kinds = @{ 20 = 'DDR'; 21 = 'DDR2'; 24 = 'DDR3'; 26 = 'DDR4'; 30 = 'LPDDR4'; 34 = 'DDR5'; 35 = 'LPDDR5' }
$first = $sticks | Select-Object -First 1
$rows = @(
    @('Type', $kinds[[int]$first.SMBIOSMemoryType]),
    @('Running at', ('{0:N0} MT/s' -f $first.ConfiguredClockSpeed)),
    @('Default speed', ('{0:N0} MT/s' -f $first.Speed)),
    @('Voltage', $(if ($first.ConfiguredVoltage) { '{0:0.0#} V' -f ($first.ConfiguredVoltage / 1000) })),
    @('Slots', "$($sticks.Count) of $($array.MemoryDevices) used"),
    @('Most it can hold', $(if ($array.MaxCapacityEx) { Format-Size ($array.MaxCapacityEx * 1KB) }))
)
foreach ($s in $sticks) { $rows += , @($(if ($s.DeviceLocator -match 'Channel\s*([A-Z])') { "Stick in channel $($Matches[1])" } else { $s.DeviceLocator }), ("$(Format-Size $s.Capacity) $($s.Manufacturer) $($s.PartNumber)" -replace '\s+', ' ')) }
Add-Section 'Memory' (Format-Size ($sticks | Measure-Object Capacity -Sum).Sum) $rows

# ---- Drives
foreach ($d in Get-PhysicalDisk | Sort-Object { [int]$_.DeviceId }) {
    $wmi = Get-CimInstance Win32_DiskDrive -Filter "Index=$($d.DeviceId)"
    $link = $null
    if ($d.BusType -eq 'NVMe') {
        $parent = (Get-PnpDeviceProperty -InstanceId $wmi.PNPDeviceID -KeyName 'DEVPKEY_Device_Parent').Data
        if ($parent) { $link = Get-Link $parent }
    }
    $letters = (Get-Partition -DiskNumber $d.DeviceId | Where-Object DriveLetter | ForEach-Object { "$($_.DriveLetter):" }) -join ', '
    Add-Section 'Drive' $d.FriendlyName @(
        @('Size', $(if ($d.Size -ge 1e11) { '{0} ({1:N0} GB as sold)' -f (Format-Size $d.Size), ($d.Size / 1e9) } else { Format-Size $d.Size })),
        @('Kind', $(if ($d.MediaType -eq 'SSD') { 'Solid state' } elseif ($d.MediaType -eq 'HDD') { 'Spinning disk' } elseif ($d.BusType -eq 'USB') { 'Removable' })),
        @('Connection', $(if ($link) { "NVMe, $link" } else { [string]$d.BusType })),
        @('Letter', $letters),
        @('Health', $(if ($d.HealthStatus -eq 'Healthy') { 'Good' } else { [string]$d.HealthStatus })),
        @('Drive firmware', $d.FirmwareVersion)
    )
}

# ---- Motherboard
$board = Get-CimInstance Win32_BaseBoard
$bios = Get-CimInstance Win32_BIOS
$secure = (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\SecureBoot\State').UEFISecureBootEnabled
$tpm = $pnp | Where-Object { $_.PNPClass -eq 'SecurityDevices' -and $_.Name -match 'Trusted Platform' } | Select-Object -First 1
$sound = @($pnp | Where-Object { $_.PNPClass -eq 'MEDIA' -and $_.Name -match 'Realtek|High Definition' } | ForEach-Object Name | Select-Object -Unique)
Add-Section 'Motherboard' "$($board.Manufacturer) $($board.Product)" @(
    @('Firmware', $bios.SMBIOSBIOSVersion),
    @('Firmware date', $(if ($bios.ReleaseDate) { $bios.ReleaseDate.ToString('MMM d, yyyy', [Globalization.CultureInfo]::InvariantCulture) })),
    @('Secure Boot', $(if ($null -ne $secure) { if ($secure) { 'On' } else { 'Off' } })),
    @('Security chip', $(if ($tpm) { $tpm.Name -replace 'Trusted Platform Module', 'TPM' })),
    @('Sound', ($sound -join ', '))
)

# ---- Network
$listed = @()
foreach ($n in Get-NetAdapter -Physical | Sort-Object { $_.Status -ne 'Up' }, Name) {
    # One Wi-Fi card can show up as several adapters.
    $model = $n.InterfaceDescription -replace ' #\d+$', ''
    if ($model -match 'Bluetooth' -or $listed -contains $model) { continue }
    $listed += $model
    $link = Get-Link $n.PnPDeviceID
    $wifi = $n.PhysicalMediaType -match '802.11'
    Add-Section $(if ($wifi) { 'Wi-Fi' } else { 'Wired network' }) $model @(
        @('Connected', $(if ($n.Status -eq 'Up') { 'Yes' } else { 'No' })),
        $(if ($n.Status -eq 'Up') { , @('Connection speed', ('{0} down, {1} up' -f (($n.ReceiveLinkSpeed / 1e6).ToString('N0') + ' Mbps'), (($n.TransmitLinkSpeed / 1e6).ToString('N0') + ' Mbps'))) }),
        $(if ($link) { , @('Slot', $link) }),
        @('Driver', "$($n.DriverVersion), $($n.DriverDate)")
    )
}

# ---- Screens
$names = @{}
Get-CimInstance -Namespace root\wmi WmiMonitorID | ForEach-Object {
    $names[($_.InstanceName -split '\\')[1]] = @{ name = (-join ($_.UserFriendlyName | Where-Object { $_ } | ForEach-Object { [char]$_ })); year = $_.YearOfManufacture }
}
$sizes = @{}
Get-CimInstance -Namespace root\wmi WmiMonitorBasicDisplayParams | ForEach-Object { $sizes[($_.InstanceName -split '\\')[1]] = [math]::Sqrt([math]::Pow($_.MaxHorizontalImageSize, 2) + [math]::Pow($_.MaxVerticalImageSize, 2)) / 2.54 }
foreach ($line in [Specs]::Screens()) {
    $f = $line -split '\|'
    $known = $names[$f[0]]
    Add-Section $(if ($f[4] -eq 'True') { 'Main screen' } else { 'Other screen' }) $(if ($known.name) { $known.name } else { 'Screen' }) @(
        @('Resolution', "$($f[1]) x $($f[2])"),
        @('Refresh rate', "$($f[3]) Hz"),
        @('Size', $(if ($sizes[$f[0]]) { 'About {0:0} inches' -f $sizes[$f[0]] })),
        $(if ($known.year -gt 2000 -and $known.year -le (Get-Date).Year) { , @('Made in', $known.year) })
    )
}

# ---- Windows
$w = Get-ItemProperty 'HKLM:\SOFTWARE\Microsoft\Windows NT\CurrentVersion'
Add-Section 'Windows' ($os.Caption -replace '^Microsoft ', '') @(
    @('Version', $w.DisplayVersion),
    @('Build', "$($w.CurrentBuild).$($w.UBR)"),
    @('Installed', $os.InstallDate.ToString('MMM d, yyyy', [Globalization.CultureInfo]::InvariantCulture)),
    @('Kind', $os.OSArchitecture)
)

ConvertTo-Json @{ sections = $sections } -Compress -Depth 6
