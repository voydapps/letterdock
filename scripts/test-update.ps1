# Update test (runs on a GitHub-hosted Windows runner ONLY: it installs Letterdock for the current Windows user and
# uses the real data folder, so it refuses to run anywhere else).
# Proves that the version that people have now updates itself to the one that was just built:
# 1) find the newest PUBLISHED release, download its installer, check it, install it; 2) send this copy to a local
# update feed that offers the fresh build; 3) start it with some data; it must find and download the update by itself
# (first check 30 s after the start); 4) press its "Restart" button; 5) the new version must be installed, start again
# by itself, stay up, and have the data, the settings and the Windows registration of the old one.
#
# What this does not cover: the old app asks 127.0.0.1 (provider "generic") and not github.com, because the new
# release is not there yet. That part has two tests of its own: step 1 finds the published release with the real GitHub
# provider of electron-updater and the real github.com (scripts/lib/update-check.mjs), and
# tests/unit/updateVersions.test.ts lets the same code find 0.10.0. Also not covered: closing the app without
# "Restart" (it then installs too, but does not start again), and Windows warnings about unsigned programs.
param([string]$ReleaseDir = 'release')
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') {
  throw 'This script replaces the installed Letterdock and uses its real data folder. It runs on GitHub-hosted runners only.'
}

$installDir = Join-Path $env:LOCALAPPDATA 'Programs\letterdock'
$exe = Join-Path $installDir 'Letterdock.exe'
$feedConfig = Join-Path $installDir 'resources\app-update.yml'
$cacheDir = Join-Path $env:LOCALAPPDATA 'letterdock-updater'
$data = Join-Path $env:APPDATA 'Letterdock'
$mainLog = Join-Path $data 'logs\main.log'
$engineLog = Join-Path $data 'logs\engine.log'
$database = Join-Path $data 'mail.db'
$unpacked = Join-Path $ReleaseDir 'win-unpacked'
$work = Join-Path $env:RUNNER_TEMP 'update-test'
$feed = Join-Path $work 'feed'
$feedLog = Join-Path $work 'feed.log'
$logsOut = Join-Path $env:RUNNER_TEMP 'update-test-logs'
$helper = Join-Path $PSScriptRoot 'update-test.mjs'
$onTag = "$env:GITHUB_REF".StartsWith('refs/tags/')
$clock = [Diagnostics.Stopwatch]::StartNew()

function Write-Step([string]$Text) { Write-Host ("== [{0,5:n1} s] {1}" -f $clock.Elapsed.TotalSeconds, $Text) }
function Write-Ok([string]$Text) { Write-Host "  ok: $Text" }

# Runs a command of update-test.mjs. Its last "PROBLEM:" line becomes the error of this script.
function Invoke-Helper {
  $problem = $null
  & node $helper @args | ForEach-Object {
    if ("$_".StartsWith('PROBLEM: ')) { $problem = "$_".Substring(9) } else { Write-Host $_ }
  }
  if ($problem) { throw $problem }
  if ($LASTEXITCODE -ne 0) { throw "update-test.mjs $($args[0]) ended with exit code $LASTEXITCODE" }
}
# Waits until the block gives a value (and returns it). The block can throw to stop at once.
function Wait-Until([int]$Seconds, [string]$Problem, [scriptblock]$Block) {
  $end = (Get-Date).AddSeconds($Seconds)
  while ($true) {
    $value = & $Block
    if ($value) { return $value }
    if ((Get-Date) -gt $end) { throw "$Problem (waited $Seconds s)" }
    Start-Sleep -Milliseconds 500
  }
}
function Get-Sha512Base64([string]$Path) {
  $hex = (Get-FileHash -LiteralPath $Path -Algorithm SHA512).Hash
  $bytes = [byte[]]::new($hex.Length / 2)
  for ($i = 0; $i -lt $bytes.Length; $i++) { $bytes[$i] = [Convert]::ToByte($hex.Substring($i * 2, 2), 16) }
  return [Convert]::ToBase64String($bytes)
}
function Get-LogEntries([string]$Path) {
  if (-not (Test-Path -LiteralPath $Path)) { return @() }
  foreach ($line in (Get-Content -LiteralPath $Path)) {
    try { $line | ConvertFrom-Json } catch { continue } # (the last line may be half written)
  }
}
function Get-Starts([string]$Version) { @(Get-LogEntries $mainLog | Where-Object { $_.msg -eq 'starting' -and $_.version -eq $Version }).Count }
function Get-EngineStarts { @(Get-LogEntries $engineLog | Where-Object { "$($_.msg)".Contains('engine started') }).Count }
function Get-AppProcesses { @(Get-Process -Name 'Letterdock' -ErrorAction SilentlyContinue) }
function Get-Installers {
  @(Get-Process -ErrorAction SilentlyContinue | Where-Object { $_.Name -like 'Letterdock-Setup*' -or $_.Name -eq 'old-uninstaller' })
}
function Get-InstalledVersion {
  if (-not (Test-Path -LiteralPath $exe)) { return 'none (Letterdock.exe is missing)' }
  return ((Get-Item -LiteralPath $exe).VersionInfo.ProductVersion -replace '^(\d+\.\d+\.\d+)\.0$', '$1')
}
function Get-UninstallEntries {
  foreach ($root in @('HKCU:\Software', 'HKLM:\Software', 'HKLM:\Software\WOW6432Node')) {
    Get-ChildItem "$root\Microsoft\Windows\CurrentVersion\Uninstall" -ErrorAction SilentlyContinue |
      ForEach-Object { Get-ItemProperty -LiteralPath $_.PSPath } | Where-Object { $_.DisplayName -like 'Letterdock*' }
  }
}
function Assert-OneUninstallEntry([string]$Version) {
  $entries = @(Get-UninstallEntries)
  $have = ($entries | ForEach-Object { "$($_.DisplayName) $($_.DisplayVersion)" }) -join ', '
  if ($entries.Count -ne 1) { throw "Expected one Letterdock in the list of installed apps, found $($entries.Count): $have" }
  if ($entries[0].DisplayVersion -ne $Version) { throw "The list of installed apps says version $($entries[0].DisplayVersion), expected $Version" }
  if ($entries[0].UninstallString -notlike "*$installDir\Uninstall Letterdock.exe*") { throw "Unexpected uninstall command: $($entries[0].UninstallString)" }
}
# What makes Letterdock open mailto: links and .eml files and start at sign-in. Written by the installer and the app.
function Get-Registration {
  $values = [ordered]@{}
  foreach ($v in @(
      @('Software\Classes\Letterdock.Url.mailto\shell\open\command', ''),
      @('Software\Classes\Letterdock.eml\shell\open\command', ''),
      @('Software\Classes\.eml\OpenWithProgids', 'Letterdock.eml'),
      @('Software\Letterdock\Capabilities\URLAssociations', 'mailto'),
      @('Software\Letterdock\Capabilities\FileAssociations', '.eml'),
      @('Software\RegisteredApplications', 'Letterdock'),
      @('Software\Classes\mailto\shell\open\command', ''),
      @('Software\Microsoft\Windows\CurrentVersion\Run', 'app.letterdock'))) {
    $key = Get-Item -LiteralPath "HKCU:\$($v[0])" -ErrorAction SilentlyContinue
    $value = if ($key) { $key.GetValue($v[1], $null) } else { $null }
    $values["$($v[0]) [$($v[1])]"] = if ($null -eq $value) { 'MISSING' } else { "'$value'" }
  }
  return $values
}
function Get-Shortcuts {
  $folders = @([Environment]::GetFolderPath('Desktop'), [Environment]::GetFolderPath('Programs'))
  return @($folders | ForEach-Object { Join-Path $_ 'Letterdock.lnk' } | Where-Object { Test-Path -LiteralPath $_ })
}
function Get-FileList([string]$Folder) {
  $base = (Resolve-Path -LiteralPath $Folder).Path.TrimEnd('\')
  $list = @{}
  foreach ($f in (Get-ChildItem -LiteralPath $base -Recurse -File -Force)) { $list[$f.FullName.Substring($base.Length + 1)] = $f.Length }
  return $list
}
# The setup of the published release. Three tries, about 4 minutes at most: together with the search for the release
# (under 4 minutes, see update-test.mjs) this must stay well below the limit of the step in release.yml, or the step is
# killed before it can say what to do. (Normally the download takes a few seconds.)
function Get-OldSetup($Found, [string]$Target) {
  $url = $Found.url
  $what = ''
  foreach ($wait in 5, 15, 0) {
    & curl.exe --silent --show-error --fail --location --connect-timeout 15 --max-time 75 --output $Target $url
    if ($LASTEXITCODE -ne 0) { $what = "curl ended with code $LASTEXITCODE" }
    elseif ((Get-Sha512Base64 $Target) -ne $Found.sha512) { $what = "the file ($((Get-Item -LiteralPath $Target).Length) bytes) does not have the sha512 of its latest.yml" }
    else { return }
    Write-Host "  download failed: $what"
    Start-Sleep -Seconds $wait
  }
  throw ("The published installer could not be downloaded from $url (3 tries): $what. This is not a fault of the new version. Try the address in a " +
    'browser and look at https://www.githubstatus.com, then use "Re-run failed jobs". If the checksum is still wrong, the PUBLISHED release is ' +
    'damaged: its setup file and its latest.yml do not belong together, and nobody can update to it.')
}

$server = $null
$app = $null
$passed = $false
try {
  if (Test-Path -LiteralPath $work) { Remove-Item -LiteralPath $work -Recurse -Force }
  New-Item -ItemType Directory -Force -Path $feed | Out-Null

  Write-Step 'The newest published release'
  Invoke-Helper find "$work\found.json"
  $found = Get-Content -LiteralPath "$work\found.json" -Raw | ConvertFrom-Json
  $old = $found.oldVersion
  $new = $found.newVersion
  if (-not $found.isUpdate) {
    $text = "version $new (package.json) is not newer than the published $old"
    if ($onTag) { throw "This is a release, but $text. No installed Letterdock would take it. Set a higher version and make a new tag." }
    Write-Host "::notice::Update test SKIPPED: $text, so there is no update to test."
    $passed = $true
    return
  }

  # The new files, as the publish job will upload them. Copies: nothing here may change the files in $ReleaseDir.
  $setupName = "Letterdock-Setup-$new.exe"
  foreach ($name in @($setupName, "$setupName.blockmap", 'latest.yml')) { Copy-Item -LiteralPath (Join-Path $ReleaseDir $name) -Destination $feed }
  $yml = Get-Content -LiteralPath "$feed\latest.yml" -Raw
  if ($yml -notmatch "(?m)^version: $([regex]::Escape($new))\s*$") { throw "The new latest.yml is not for version ${new}: $yml" }
  $newFeedConfig = Get-Content -LiteralPath "$unpacked\resources\app-update.yml" -Raw

  Write-Step "Download and install the published $old"
  foreach ($path in @($exe, $data)) {
    if (Test-Path -LiteralPath $path) { throw "$path exists already. The update test needs a Windows user without Letterdock; did the installer self-test leave it?" }
  }
  # What the installer self-test leaves after its uninstall: the uninstaller itself (it ran in place, "_?=") and the
  # copy of the setup that every installer keeps for the next update.
  foreach ($path in @($installDir, $cacheDir)) { if (Test-Path -LiteralPath $path) { Remove-Item -LiteralPath $path -Recurse -Force } }
  $oldSetup = Join-Path $work $found.file
  Get-OldSetup $found $oldSetup
  Write-Ok "the checksum of $($found.file) is the one in its latest.yml"
  # Lets the old app download only what changed, as with GitHub. Without it the app downloads the whole file.
  & curl.exe --silent --show-error --fail --location --retry 1 --retry-all-errors --connect-timeout 10 --max-time 20 --output "$feed\$($found.file).blockmap" "$($found.url).blockmap"
  if ($LASTEXITCODE -ne 0) { Write-Host "::warning::Update test: no blockmap of $old on GitHub; the update is tested with a full download." }
  $p = Start-Process -FilePath $oldSetup -ArgumentList '/S' -PassThru
  $null = $p.Handle   # keeps the handle open, so ExitCode can be read after the process ended
  if (-not $p.WaitForExit(120000)) { throw "The installer of $old did not finish in 120 s" }
  if ($p.ExitCode -ne 0) { throw "The installer of $old ended with exit code $($p.ExitCode)" }
  if ((Get-InstalledVersion) -ne $old) { throw "Installed version is $(Get-InstalledVersion), expected $old" }
  Assert-OneUninstallEntry $old
  Write-Ok "$old is installed"

  Write-Step 'Send the installed copy to the local feed'
  $oldFeedConfig = Get-Content -LiteralPath $feedConfig -Raw
  foreach ($c in @(@("The published $old", $oldFeedConfig), @('The new version', $newFeedConfig))) {
    foreach ($line in @('provider: github', 'owner: voydapps', 'repo: letterdock')) {
      if ($c[1] -notmatch "(?m)^$line\s*$") { throw "$($c[0]) does not look for updates in the releases of voydapps/letterdock (app-update.yml has no '$line'): $($c[1])" }
    }
  }
  $server = Start-Process -FilePath 'node' -ArgumentList @("`"$helper`"", 'serve', "`"$feed`"", "`"$work\port.txt`"", "`"$feedLog`"") -PassThru -WindowStyle Hidden
  $port = Wait-Until 20 'The local update feed did not start' { Get-Content -LiteralPath "$work\port.txt" -ErrorAction SilentlyContinue }
  # One range per request, as the GitHub provider does it.
  Set-Content -LiteralPath $feedConfig -Encoding ascii -Value @(
    'provider: generic', "url: http://127.0.0.1:$port", 'useMultipleRangeRequest: false', 'updaterCacheDirName: letterdock-updater')
  # Files that only the old version has: the update must remove them.
  foreach ($name in @('only-in-the-old-version.txt', 'resources\only-in-the-old-version.txt')) { Set-Content -LiteralPath (Join-Path $installDir $name) -Value 'old' }

  Write-Step "Start $old with some data"
  New-Item -ItemType Directory -Force -Path $data | Out-Null
  $settings = '{"app":{"closeToTray":false,"launchAtLogin":true,"undoSendDelayMs":10000}}'
  [IO.File]::WriteAllText("$data\settings.json", $settings)
  $listener = [Net.Sockets.TcpListener]::new([Net.IPAddress]::Loopback, 0)
  $listener.Start(); $debugPort = $listener.LocalEndpoint.Port; $listener.Stop()
  # The port is only used to read the update status and to press the button, never to start a check.
  $app = Start-Process -FilePath $exe -ArgumentList "--remote-debugging-port=$debugPort" -PassThru
  $null = $app.Handle
  $null = Wait-Until 60 "$old did not come up (window, mail engine, registration for mailto:)" {
    $app.Refresh()
    if ($app.HasExited) { throw "$old ended during its start (exit code $($app.ExitCode))" }
    $app.MainWindowHandle -ne 0 -and (Get-EngineStarts) -gt 0 -and (Test-Path -LiteralPath "$data\mailto-registered.txt")
  }
  Invoke-Helper fill $debugPort
  Invoke-Helper db $database "$work\db-before.json"
  $databaseMade = (Get-Item -LiteralPath $database).CreationTimeUtc
  $engineStarts = Get-EngineStarts
  $registration = Get-Registration
  foreach ($k in $registration.Keys) { if ($registration[$k] -eq 'MISSING') { throw "$old did not register itself with Windows: $k is missing" } }
  $shortcuts = @(Get-Shortcuts)

  Write-Step "$old looks for the update by itself (30 s after its start), downloads it, and gets `"Restart`""
  Invoke-Helper update $debugPort $new 150
  $requests = @(Get-LogEntries $feedLog)
  $setupRequests = @($requests | Where-Object { $_.name -eq $setupName })
  $bytes = ($setupRequests | Measure-Object -Property bytes -Sum).Sum
  $size = (Get-Item -LiteralPath "$feed\$setupName").Length
  $how = if ($setupRequests | Where-Object { $_.status -eq 200 }) { 'the whole file' } else { 'only the changed parts' }
  Write-Ok ("downloaded $how from the feed: {0:n1} MB in {1} requests; the setup has {2:n1} MB" -f ($bytes / 1MB), $setupRequests.Count, ($size / 1MB))

  Write-Step 'The installer replaces the app and starts it again'
  $pressed = $clock.Elapsed.TotalSeconds
  if (-not $app.WaitForExit(45000)) { throw "$old did not close within 45 s after `"Restart`"" }
  $up = Wait-Until 120 "$new did not start by itself after the update" {
    if (@(Get-LogEntries $mainLog | Where-Object { "$($_.msg)".StartsWith('the update did not start') }).Count -gt 0) { throw "The installer did not end $old in 30 s, so $old started itself again" }
    if ((Get-Starts $old) -gt 1) { throw "After the update the OLD version $old started again. Installed version: $(Get-InstalledVersion)" }
    if ((Get-Starts $new) -gt 0 -and (Get-EngineStarts) -gt $engineStarts) { Get-AppProcesses | Where-Object { $_.MainWindowHandle -ne 0 } | Select-Object -First 1 }
  }
  $null = $up.Handle
  Write-Ok ("$new is up {0:n1} s after `"Restart`"" -f ($clock.Elapsed.TotalSeconds - $pressed))
  $null = Wait-Until 60 'The installer is still running' { (Get-Installers).Count -eq 0 }
  # Still there a while later: no crash after the first paint, no second restart.
  Start-Sleep -Seconds 15
  $up.Refresh()
  if ($up.HasExited) { throw "$new ended shortly after the update (exit code $($up.ExitCode))" }
  if ((Get-Starts $new) -ne 1) { throw "$new started $(Get-Starts $new) times after the update, expected once" }
  Write-Ok "$new stays up"
  if (-not $up.CloseMainWindow()) { throw "Could not ask the window of $new to close" }
  if (-not $up.WaitForExit(30000)) { throw "$new did not close within 30 s" }
  $null = Wait-Until 15 "Processes of $new are still running after it closed" { (Get-AppProcesses).Count -eq 0 }

  Write-Step 'What the update left behind'
  if ((Get-InstalledVersion) -ne $new) { throw "Letterdock.exe is version $(Get-InstalledVersion), expected $new" }
  Write-Ok "Letterdock.exe is version $new"
  Assert-OneUninstallEntry $new
  Write-Ok "one entry in the list of installed apps, version $new"

  $want = Get-FileList $unpacked
  $have = Get-FileList $installDir
  $byInstaller = @('Uninstall Letterdock.exe', 'uninstallerIcon.ico')
  $extra = @($have.Keys | Where-Object { -not $want.ContainsKey($_) -and $byInstaller -notcontains $_ } | Sort-Object)
  $missing = @($want.Keys | Where-Object { -not $have.ContainsKey($_) } | Sort-Object)
  $different = @($want.Keys | Where-Object { $have.ContainsKey($_) -and $have[$_] -ne $want[$_] } | Sort-Object)
  if ($extra) { throw "Files that do not belong to $new are in the program folder: $($extra -join ', ')" }
  if ($missing) { throw "Files of $new are missing in the program folder: $($missing -join ', ')" }
  if ($different) { throw "Files in the program folder are not those of ${new}: $($different -join ', ')" }
  Write-Ok "the program folder has the $($want.Count) files of $new and nothing of $old"
  if ((Get-Content -LiteralPath $feedConfig -Raw) -ne $newFeedConfig) { throw 'app-update.yml of the installed app is not the one of the new version' }
  Write-Ok 'the installed app looks for updates on GitHub again'

  if ((Get-Item -LiteralPath $database).CreationTimeUtc -ne $databaseMade) { throw 'mail.db was made anew during the update' }
  Invoke-Helper db $database --than "$work\db-before.json"
  $app0 = (Get-Content -LiteralPath "$data\settings.json" -Raw | ConvertFrom-Json).app
  if ($app0.undoSendDelayMs -ne 10000 -or $app0.launchAtLogin -ne $true) { throw "The settings changed: $($app0 | ConvertTo-Json -Compress)" }
  if ((Get-Starts $old) -ne 1) { throw 'The log of the old version is gone: this is not the same data folder' }
  Write-Ok 'the same data folder: database, settings and log'

  $after = Get-Registration
  foreach ($k in $registration.Keys) { if ($after[$k] -ne $registration[$k]) { throw "Registration with Windows changed: $k was $($registration[$k]), is $($after[$k])" } }
  Write-Ok "mailto:, .eml and start at sign-in are registered as before ($($registration.Count) values)"
  $lost = @($shortcuts | Where-Object { -not (Test-Path -LiteralPath $_) })
  if ($lost) { throw "Shortcuts are gone after the update: $($lost -join ', ')" }
  Write-Ok "$($shortcuts.Count) shortcuts (desktop, Start menu) are still there"

  # pino levels: 50 = error, 60 = fatal. The whole run counts, of the old and of the new version.
  $bad = @(@(Get-LogEntries $mainLog) + @(Get-LogEntries $engineLog) | Where-Object { $_.level -ge 50 } | ForEach-Object { $_ | ConvertTo-Json -Compress })
  if ($bad) { throw "Error lines in the log: $($bad -join [Environment]::NewLine)" }
  Write-Ok 'no error lines in the logs'

  Write-Host '  what the app wrote in its log:'
  foreach ($e in (Get-LogEntries $mainLog)) {
    if ("$($e.msg)" -match '^(starting|update |installing|closed;|Found version|Install)') {
      $time = if ($e.time -is [ValueType] -and $e.time -isnot [datetime]) { [DateTimeOffset]::FromUnixTimeMilliseconds([long]$e.time).ToString('HH:mm:ss.fff') } else { "$($e.time)" }
      Write-Host "    $time $($e.msg) $($e.version)"
    }
  }

  $passed = $true
  Write-Step "Update test passed: $old found $new, downloaded it, installed it and started again with its data."
} catch {
  Write-Host "::error title=Update test::$(($_.Exception.Message -replace '%', '%25') -replace "`r?`n", '%0A')"
  throw
} finally {
  if (-not $passed) {
    New-Item -ItemType Directory -Force -Path $logsOut | Out-Null
    & {
      "Installed version: $(Get-InstalledVersion)"
      'List of installed apps:'; Get-UninstallEntries | Format-List DisplayName, DisplayVersion, UninstallString
      'Registration:'; Get-Registration | Format-List
      'Processes:'; @(Get-AppProcesses) + @(Get-Installers) | Format-Table Id, Name, StartTime, Path
      'Program folder:'; if (Test-Path -LiteralPath $installDir) { Get-ChildItem -LiteralPath $installDir -Recurse -File | Format-Table Length, LastWriteTime, FullName }
      'Downloads of the updater:'; if (Test-Path -LiteralPath $cacheDir) { Get-ChildItem -LiteralPath $cacheDir -Recurse -File | Format-Table Length, LastWriteTime, FullName }
    } | Out-String -Width 250 | Set-Content -LiteralPath "$logsOut\state.txt"
    foreach ($f in @($mainLog, $engineLog, $feedLog, $feedConfig, "$feed\latest.yml", "$data\settings.json")) {
      if (Test-Path -LiteralPath $f) { Copy-Item -LiteralPath $f -Destination $logsOut }
    }
    foreach ($f in @($mainLog, $feedLog)) {
      if (Test-Path -LiteralPath $f) { Write-Host "---- last lines of $f"; Get-Content -LiteralPath $f -Tail 25 | Write-Host }
    }
  }
  if ($server -and -not $server.HasExited) { Stop-Process -Id $server.Id -Force -ErrorAction SilentlyContinue }
  Get-AppProcesses | Stop-Process -Force -ErrorAction SilentlyContinue
  # The installed app stays: the machine is thrown away after the job, and no later step uses it.
}
