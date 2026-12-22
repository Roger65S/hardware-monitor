# Lists what crashed in the last 90 days, from Windows' own log, as JSON.
# Started by server.mjs when Records is opened. Reads only; no administrator
# rights needed.
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding $false
$since = (Get-Date).AddDays(-90)
$found = New-Object System.Collections.ArrayList
$names = @{}

function Get-Events([hashtable]$filter) { $filter.StartTime = $since; Get-WinEvent -FilterHashtable $filter }
function Add-Found([datetime]$when, [string]$kind, [string]$id, [string]$name) {
    [void]$found.Add([ordered]@{ t = [DateTimeOffset]::new($when).ToUnixTimeMilliseconds(); kind = $kind; id = $id; name = $name })
}
function Get-AppName([string]$file, [string]$path) {
    if (-not $names.ContainsKey($file)) {
        $name = $null
        if ($path -and (Test-Path -LiteralPath $path)) { $name = [Diagnostics.FileVersionInfo]::GetVersionInfo($path).FileDescription }
        $names[$file] = if ("$name".Trim()) { "$name".Trim() } else { $file -replace '\.exe.*$', '' }
    }
    $names[$file]
}

Get-Events @{ LogName = 'Application'; ProviderName = 'Application Error'; Id = 1000 } | ForEach-Object {
    $file = [string]$_.Properties[0].Value
    Add-Found $_.TimeCreated 'crash' ($file -replace '\.exe.*$', '') (Get-AppName $file ([string]$_.Properties[10].Value))
}
Get-Events @{ LogName = 'Application'; ProviderName = 'Application Hang'; Id = 1002 } | ForEach-Object {
    $file = [string]$_.Properties[0].Value
    Add-Found $_.TimeCreated 'hang' ($file -replace '\.exe.*$', '') (Get-AppName $file ([string]$_.Properties[5].Value))
}
# Windows writes this on the way back up, when it had not been shut down.
Get-Events @{ LogName = 'System'; ProviderName = 'Microsoft-Windows-Kernel-Power'; Id = 41 } | ForEach-Object {
    if ([int64]$_.Properties[0].Value -ne 0) { Add-Found $_.TimeCreated 'bluescreen' 'pc' 'This PC' } else { Add-Found $_.TimeCreated 'off' 'pc' 'This PC' }
}
# The graphics driver writes several lines for one problem, so count a burst once.
$last = [datetime]::MinValue
@(Get-Events @{ LogName = 'System'; ProviderName = 'nvlddmkm', 'Display'; Level = 1, 2 }) | Sort-Object TimeCreated | ForEach-Object {
    if (($_.TimeCreated - $last).TotalMinutes -gt 2) { Add-Found $_.TimeCreated 'graphics' 'graphics' 'Graphics driver' }
    $last = $_.TimeCreated
}
$oldest = (Get-WinEvent -LogName Application -Oldest -MaxEvents 1).TimeCreated
if ($oldest -lt $since) { $oldest = $since }
ConvertTo-Json @{ crashes = @($found | Sort-Object { $_.t } -Descending); since = [DateTimeOffset]::new($oldest).ToUnixTimeMilliseconds() } -Compress -Depth 4
