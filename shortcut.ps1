# Puts a Hardware Monitor icon on the desktop.
$node = (Get-Command node -ErrorAction Stop).Source
$link = (New-Object -ComObject WScript.Shell).CreateShortcut((Join-Path ([Environment]::GetFolderPath('Desktop')) 'Hardware Monitor.lnk'))
$link.TargetPath = $node
$link.Arguments = '"' + (Join-Path $PSScriptRoot 'launch.mjs') + '"'
$link.WorkingDirectory = $PSScriptRoot
$link.IconLocation = (Join-Path $PSScriptRoot 'icon.ico') + ',0'
$link.WindowStyle = 7
$link.Save()
'Added Hardware Monitor to the desktop.'
