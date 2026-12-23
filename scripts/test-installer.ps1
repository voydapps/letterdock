# Installer self-test (runs on the GitHub Windows runner ONLY: it installs over and uninstalls the Letterdock of
# the current Windows user, so it refuses to run anywhere else).
# 1) silent install; 2) break the old uninstaller; 3) silent install again (as an update would);
# 4) assert it succeeded, the app files were replaced, the uninstall entry still exists, and the mailto: and
# .eml registration is written (.eml must NOT become the default); 5) run the uninstaller and assert the
# registration is gone. Between 4 and 5 the installed app is really started (packaged start test) with a
# throwaway data folder and no accounts; that run must not register anything with Windows. What the running app
# registers (mailto: command, start at sign-in, notification keys) is written by hand here: both kinds of
# update must keep it. The uninstaller runs twice: entries of other programs survive it, ours do not.
param([string]$ReleaseDir = 'release')
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true') { throw 'This script replaces the installed Letterdock. It runs on GitHub Actions only.' }

$setup = Get-ChildItem -Path $ReleaseDir -Filter 'Letterdock-Setup-*.exe' | Select-Object -First 1
if (-not $setup) { throw "No Letterdock-Setup-*.exe in $ReleaseDir" }
$installDir = Join-Path $env:LOCALAPPDATA 'Programs\letterdock'
$exe = Join-Path $installDir 'Letterdock.exe'
$uninstaller = Join-Path $installDir 'Uninstall Letterdock.exe'
$regKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall'

function Stop-App {
  Get-Process -Name 'Letterdock' -ErrorAction SilentlyContinue | Stop-Process -Force -ErrorAction SilentlyContinue
  Start-Sleep -Seconds 2
}
function Install-Silent {
  $p = Start-Process -FilePath $setup.FullName -ArgumentList '/S' -Wait -PassThru
  Stop-App   # the installer starts the app after install
  return $p.ExitCode
}
function Find-UninstallEntry {
  Get-ChildItem $regKey | ForEach-Object { Get-ItemProperty $_.PSPath } |
    Where-Object { $_.DisplayName -like 'Letterdock*' } | Select-Object -First 1
}

function Get-RegValueOrNull([string]$Path, [string]$Name) {
  $item = Get-Item -LiteralPath $Path -ErrorAction SilentlyContinue
  if (-not $item) { return $null }
  return $item.GetValue($Name, $null)
}

# What Electron writes when the running app registers itself with Windows: the mailto: command, the start at
# sign-in (value name = appId) and a CLSID key with a random name for notifications.
$mailtoCommand = 'HKCU:\Software\Classes\mailto\shell\open\command'
$runKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Run'
$approvedKey = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run'
$runName = 'app.letterdock'
$clsidRoot = 'HKCU:\Software\Classes\CLSID'
$ourClsid = '{0D0C0001-1E77-4D0C-8000-000000000001}'
$ourClsid2 = '{0D0C0001-1E77-4D0C-8000-000000000002}'
$otherClsid = '{0D0C0001-1E77-4D0C-8000-000000000003}'
$otherExe = 'C:\Program Files\OtherMail\other.exe'
$otherApp = "`"$otherExe`" `"%1`""
function Set-MailtoCommand([string]$Value) {
  New-Item -Path $mailtoCommand -Force | Out-Null
  Set-Item -LiteralPath $mailtoCommand -Value $Value
}
function Set-RunEntry([string]$Command) {
  foreach ($k in @($runKey, $approvedKey)) { if (-not (Test-Path -LiteralPath $k)) { New-Item -Path $k -Force | Out-Null } }
  New-ItemProperty -LiteralPath $runKey -Name $runName -Value $Command -PropertyType String -Force | Out-Null
  New-ItemProperty -LiteralPath $approvedKey -Name $runName -Value ([byte[]](2, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0)) -PropertyType Binary -Force | Out-Null
}
function Set-ToastServer([string]$Clsid, [string]$Command) {
  $k = "$clsidRoot\$Clsid"
  New-Item -Path "$k\LocalServer32" -Force | Out-Null
  Set-Item -LiteralPath $k -Value 'Electron Notification Activator'
  New-ItemProperty -LiteralPath $k -Name 'CustomActivator' -Value 1 -PropertyType DWord -Force | Out-Null
  Set-Item -LiteralPath "$k\LocalServer32" -Value $Command
}
function Set-RegisteredByApp {
  Set-MailtoCommand "`"$exe`" `"%1`""
  Set-RunEntry "`"$exe`" --hidden"
  # Two keys side by side: deleting one while going through the list must not skip the other.
  Set-ToastServer $ourClsid $exe
  Set-ToastServer $ourClsid2 $exe
  Set-ToastServer $otherClsid $otherExe
}
function Assert-RegisteredByApp([string]$When) {
  if ((Get-RegValueOrNull $mailtoCommand '') -ne "`"$exe`" `"%1`"") { throw "mailto: command lost $When" }
  if ((Get-RegValueOrNull $runKey $runName) -ne "`"$exe`" --hidden") { throw "start-at-sign-in entry lost $When" }
  if ($null -eq (Get-RegValueOrNull $approvedKey $runName)) { throw "start-at-sign-in on/off mark lost $When" }
  foreach ($c in @($ourClsid, $ourClsid2, $otherClsid)) { if (-not (Test-Path -LiteralPath "$clsidRoot\$c")) { throw "notification key lost $When" } }
}
function Get-RunNames {
  $item = Get-Item -LiteralPath $runKey -ErrorAction SilentlyContinue
  if (-not $item) { return '' }
  return (@($item.GetValueNames()) | Sort-Object) -join '|'
}
function Get-ToastServers {
  $found = foreach ($k in (Get-ChildItem $clsidRoot -ErrorAction SilentlyContinue)) {
    if ([string]$k.GetValue('') -like '*Notification Activator*') { $k.PSChildName }
  }
  return (@($found) | Sort-Object) -join '|'
}
function Uninstall-Silent {
  # _?= makes the NSIS uninstaller run in place, so -Wait really waits for it.
  $u = Start-Process -FilePath $uninstaller -ArgumentList "/S _?=$installDir" -Wait -PassThru
  if ($u.ExitCode -ne 0) { throw "Uninstaller exited with $($u.ExitCode)" }
  Stop-App
}

# Packaged start test: the installed exe must really come up, not only exist on disk. LETTERDOCK_DATA_DIR
# (read by installed builds too, src/main/index.ts) moves every file the app writes into a temp folder.
# Proof of "up": the process stays alive, the main window appears, main.log says the taskbar overlay is
# native (koffi loaded; a fallback that names a Windows HRESULT also counts: koffi loaded and called Windows,
# only the runner's taskbar refused), engine.log says "engine started" (better-sqlite3 loaded and the schema was
# migrated: the engine opens the database before it writes that line) and mail.db exists. Then the window is
# closed (close-to-tray is off in the seeded settings, so this quits) and no log may hold an error line.
function Read-LogText([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return '' }
  return [string](Get-Content -LiteralPath $Path -Raw -ErrorAction SilentlyContinue)
}
function Test-AppStart {
  $data = Join-Path $env:RUNNER_TEMP 'letterdock-start-test'
  if (Test-Path -LiteralPath $data) { Remove-Item -LiteralPath $data -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  # No update check: a network problem must not put an error line into the log.
  [IO.File]::WriteAllText((Join-Path $data 'settings.json'), '{"app":{"autoUpdateCheck":false,"closeToTray":false}}')
  $mainLog = Join-Path $data 'logs\main.log'
  $engineLog = Join-Path $data 'logs\engine.log'
  $env:LETTERDOCK_DATA_DIR = $data
  $passed = $false
  try {
    Stop-App
    $app = Start-Process -FilePath $exe -PassThru
    $null = $app.Handle   # keeps the handle open, so ExitCode can be read after the process ended
    $deadline = (Get-Date).AddSeconds(90)
    while ($true) {
      Start-Sleep -Seconds 1
      $app.Refresh()
      if ($app.HasExited) { throw "Letterdock ended during start (exit code $($app.ExitCode))" }
      $missing = @()
      if ($app.MainWindowHandle -eq 0) { $missing += 'main window' }
      if (-not ((Read-LogText $mainLog) -match 'taskbar overlay: native|Electron fallback[^\r\n]*HRESULT')) { $missing += 'taskbar overlay (koffi)' }
      if (-not (Read-LogText $engineLog).Contains('engine started')) { $missing += '"engine started"' }
      if (-not (Test-Path -LiteralPath (Join-Path $data 'mail.db'))) { $missing += 'mail.db' }
      if ($missing.Count -eq 0) { break }
      if ((Get-Date) -gt $deadline) { throw "Letterdock did not come up in 90 s. Missing: $($missing -join ', ')" }
    }
    # Still there a while later: no crash after the first paint.
    Start-Sleep -Seconds 15
    $app.Refresh()
    if ($app.HasExited) { throw "Letterdock ended shortly after start (exit code $($app.ExitCode))" }

    if (-not $app.CloseMainWindow()) { throw 'Could not ask the main window to close' }
    if (-not $app.WaitForExit(30000)) { throw 'Letterdock did not quit within 30 s after its window was closed' }
    if ($app.ExitCode -ne 0) { throw "Letterdock quit with exit code $($app.ExitCode)" }
    Start-Sleep -Seconds 3
    if (Get-Process -Name 'Letterdock' -ErrorAction SilentlyContinue) { throw 'Letterdock processes are still running after quit' }

    # pino levels: 50 = error, 60 = fatal.
    $bad = @()
    foreach ($log in @($mainLog, $engineLog)) {
      foreach ($line in (Get-Content -LiteralPath $log)) {
        if (-not $line.Trim()) { continue }
        $entry = $line | ConvertFrom-Json
        $msg = [string]$entry.msg
        if ($msg.Contains('Electron fallback')) {
          if ($msg.Contains('HRESULT')) { Write-Warning "Taskbar refused the overlay on this runner: $msg" }
          else { $bad += $line }
        }
        if ($entry.level -ge 50) { $bad += $line }
      }
    }
    if ($bad.Count -gt 0) { throw "Error lines in the log: $($bad -join [Environment]::NewLine)" }
    $passed = $true
  } finally {
    if (-not $passed) {
      foreach ($log in @($mainLog, $engineLog)) {
        Write-Host "---- $log"
        Write-Host (Read-LogText $log)
      }
    }
    Remove-Item Env:\LETTERDOCK_DATA_DIR -ErrorAction SilentlyContinue
    Stop-App
    Remove-Item -LiteralPath $data -Recurse -Force -ErrorAction SilentlyContinue
  }
}

Write-Host '== Step 1: fresh silent install'
$code = Install-Silent
if ($code -ne 0) { throw "First install exited with $code" }
foreach ($f in @($exe, $uninstaller)) { if (-not (Test-Path $f)) { throw "Missing after first install: $f" } }

Write-Host '== Step 2: break the old uninstaller and mark the old exe'
# A real program that starts fine but exits with code 5: this is the path where the stock template
# shows an error and quits. (A file that cannot start at all is also handled, but is the easy case.)
$tmp = Join-Path $(if ($env:RUNNER_TEMP) { $env:RUNNER_TEMP } else { $env:TEMP }) 'fake-uninstaller'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
Set-Content -Path (Join-Path $tmp 'f.cs') -Encoding ascii -Value 'class P { static int Main() { return 5; } }'
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
& $csc /nologo "/out:$tmp\f.exe" "$tmp\f.cs"
if ($LASTEXITCODE -ne 0) { throw 'Could not build the fake uninstaller' }
Copy-Item -Path "$tmp\f.exe" -Destination $uninstaller -Force
$fakeLen = (Get-Item $uninstaller).Length
$marker = [byte[]](1, 2, 3, 4)
[IO.File]::WriteAllBytes($exe, $marker)   # a stale/damaged exe: must be replaced by the update
$staleLen = (Get-Item $exe).Length

Write-Host '== Step 3: silent install over the broken install'
Set-RegisteredByApp
$code = Install-Silent
if ($code -ne 0) { throw "Update install exited with $code (expected 0)" }
Assert-RegisteredByApp 'after an update whose old uninstaller failed'

Write-Host '== Step 4: assertions'
if (-not (Test-Path $exe)) { throw 'Letterdock.exe missing after update' }
if ((Get-Item $exe).Length -le $staleLen) { throw 'Letterdock.exe was not replaced by the update' }
if ((Get-Item $uninstaller).Length -eq $fakeLen) { throw 'Uninstaller was not rewritten by the new installer' }
$entry = Find-UninstallEntry
if (-not $entry) { throw 'Uninstall registry entry missing' }
if ($entry.UninstallString -notlike '*Uninstall Letterdock.exe*') { throw "Unexpected UninstallString: $($entry.UninstallString)" }
if (-not (Test-Path 'HKCU:\Software\Classes\Letterdock.Url.mailto')) { throw 'mailto registration missing' }

function Assert-EmlRegistered {
  if (-not (Test-Path 'HKCU:\Software\Classes\Letterdock.eml')) { throw '.eml ProgID missing' }
  if ((Get-RegValueOrNull 'HKCU:\Software\Classes\Letterdock.eml' '') -ne 'Email message') { throw '.eml ProgID name wrong' }
  if ((Get-RegValueOrNull 'HKCU:\Software\Classes\Letterdock.eml\DefaultIcon' '') -notlike '*Letterdock.exe,0') { throw '.eml DefaultIcon wrong' }
  $cmd = Get-RegValueOrNull 'HKCU:\Software\Classes\Letterdock.eml\shell\open\command' ''
  if ($cmd -notlike '"*Letterdock.exe" "%1"') { throw ".eml open command wrong: $cmd" }
  if ((Get-RegValueOrNull 'HKCU:\Software\Letterdock\Capabilities\FileAssociations' '.eml') -ne 'Letterdock.eml') { throw '.eml capability entry missing' }
  $open = Get-Item -LiteralPath 'HKCU:\Software\Classes\.eml\OpenWithProgids' -ErrorAction SilentlyContinue
  if (-not $open -or $open.GetValueNames() -notcontains 'Letterdock.eml') { throw 'Letterdock.eml missing in .eml OpenWithProgids' }
}
function Assert-EmlDefaultNotTaken {
  # The default app for .eml is the user's choice: we must never write it.
  if ((Get-RegValueOrNull 'HKCU:\Software\Classes\.eml' '') -eq 'Letterdock.eml') { throw 'Letterdock took over the .eml default value' }
  $choice = Get-RegValueOrNull 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\.eml\UserChoice' 'ProgId'
  if ($choice -eq 'Letterdock.eml') { throw 'Letterdock is the UserChoice for .eml (the installer must never do that)' }
}
Assert-EmlRegistered
Assert-EmlDefaultNotTaken

Write-Host '== Step 4a: a normal update (the old uninstaller works) keeps what the user chose'
$code = Install-Silent
if ($code -ne 0) { throw "Second update install exited with $code (expected 0)" }
Assert-RegisteredByApp 'after a normal update'
Assert-EmlRegistered

Write-Host '== Step 4b: start the installed app'
Set-MailtoCommand $otherApp
$runBefore = Get-RunNames
$toastBefore = Get-ToastServers
Test-AppStart
if ((Get-ToastServers) -ne $toastBefore) { throw 'the test run registered itself for notifications' }
if ((Get-RegValueOrNull $mailtoCommand '') -ne $otherApp) { throw 'the test run changed the mailto: command' }
if ((Get-RunNames) -ne $runBefore) { throw 'the test run changed the programs that start at sign-in' }

Write-Host '== Step 5a: uninstall leaves the entries of other programs alone'
Set-RunEntry "`"$otherExe`" --hidden"
Uninstall-Silent
if ((Get-RegValueOrNull $runKey $runName) -ne "`"$otherExe`" --hidden") { throw "uninstall removed another program's start-at-sign-in entry" }
if (-not (Test-Path -LiteralPath "$clsidRoot\$otherClsid")) { throw "uninstall removed another program's notification key" }
if ((Get-RegValueOrNull $mailtoCommand '') -ne $otherApp) { throw 'uninstall removed the mailto: command of another app' }
$code = Install-Silent
if ($code -ne 0) { throw "Install after uninstall exited with $code" }

Write-Host '== Step 5b: uninstall removes the registration'
Set-RegisteredByApp
Uninstall-Silent
if ($null -ne (Get-RegValueOrNull $runKey $runName) -or $null -ne (Get-RegValueOrNull $approvedKey $runName)) { throw 'start-at-sign-in entry of this install still there after uninstall' }
foreach ($c in @($ourClsid, $ourClsid2)) { if (Test-Path -LiteralPath "$clsidRoot\$c") { throw 'notification key of this install still there after uninstall' } }
if (-not (Test-Path -LiteralPath "$clsidRoot\$otherClsid")) { throw "uninstall removed another program's notification key" }
if ($null -ne (Get-RegValueOrNull $mailtoCommand '')) { throw 'mailto: command of this install still there after uninstall' }
if (Test-Path 'HKCU:\Software\Classes\Letterdock.eml') { throw '.eml ProgID still there after uninstall' }
if ($null -ne (Get-RegValueOrNull 'HKCU:\Software\Letterdock\Capabilities\FileAssociations' '.eml')) { throw '.eml capability entry still there after uninstall' }
$open = Get-Item -LiteralPath 'HKCU:\Software\Classes\.eml\OpenWithProgids' -ErrorAction SilentlyContinue
if ($open -and $open.GetValueNames() -contains 'Letterdock.eml') { throw 'Letterdock.eml still in .eml OpenWithProgids after uninstall' }
if (Test-Path 'HKCU:\Software\Classes\Letterdock.Url.mailto') { throw 'mailto ProgID still there after uninstall' }
Assert-EmlDefaultNotTaken
Write-Host 'Installer self-test passed.'
