<#
  TiTaVEND installer / updater  (Windows PowerShell 5.1 or newer)

  First install:  installs Python if no suitable version is present, copies the app
                  and your data, opens the firewall port, sets TiTaVEND to start with
                  Windows, adds a desktop shortcut and starts it.
  Update:         run the same installer from a newer zip. It only replaces program
                  files. It NEVER uninstalls or reinstalls Python, never overwrites the
                  database, pictures, backups or config.json, and backs the database
                  up before anything changes.
#>
param(
    [string]$InstallDir = "C:\TitaVend",
    [switch]$NoAutostart,
    [switch]$NoStart
)

$ErrorActionPreference = "Stop"
$Src = Split-Path -Parent $PSScriptRoot          # the unzipped TitaVend folder
$NewVersion = (Get-Content (Join-Path $Src "VERSION") -ErrorAction SilentlyContinue | Select-Object -First 1)
if (-not $NewVersion) { $NewVersion = "unknown" }
$MinPy = [version]"3.9"
$PyInstallerVersion = "3.12.8"
$TaskName = "TitaVend"

function Say($msg, $color = "Gray") { Write-Host $msg -ForegroundColor $color }
function Step($msg) { Write-Host ""; Write-Host "== $msg" -ForegroundColor Cyan }

# ---------------------------------------------------------------- admin check
$isAdmin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole(
    [Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $isAdmin) {
    Say "Please run 'Install or Update TitaVend.bat' - it asks for administrator rights." Red
    exit 1
}

New-Item -ItemType Directory -Force -Path $InstallDir | Out-Null
$LogFile = Join-Path $InstallDir "install.log"
try { Start-Transcript -Path $LogFile -Append | Out-Null } catch { }

Say "TiTaVEND installer - version $NewVersion" White
Say "Install folder: $InstallDir"

# ---------------------------------------------------------------- find Python
function Test-Python($exe) {
    if (-not $exe) { return $null }
    if ($exe -like "*\WindowsApps\*") { return $null }   # Microsoft Store stub, not a real Python
    if (-not (Test-Path $exe)) { return $null }
    try {
        $out = & $exe -c "import sys,sqlite3;print(sys.executable);print('%d.%d.%d' % sys.version_info[:3])" 2>$null
        if ($LASTEXITCODE -ne 0 -or -not $out -or $out.Count -lt 2) { return $null }
        $v = [version]$out[1]
        if ($v -lt $MinPy) { return $null }
        return [pscustomobject]@{ Exe = $out[0].Trim(); Version = $v }
    } catch { return $null }
}

function Find-Python {
    $cands = New-Object System.Collections.Generic.List[string]
    # registry (python.org installers, all users and current user)
    foreach ($root in "HKLM:\SOFTWARE\Python\PythonCore", "HKLM:\SOFTWARE\WOW6432Node\Python\PythonCore", "HKCU:\SOFTWARE\Python\PythonCore") {
        if (Test-Path $root) {
            Get-ChildItem $root -ErrorAction SilentlyContinue | ForEach-Object {
                $ip = Join-Path $_.PSPath "InstallPath"
                if (Test-Path $ip) {
                    $p = (Get-ItemProperty $ip -ErrorAction SilentlyContinue)
                    if ($p.ExecutablePath) { $cands.Add($p.ExecutablePath) }
                    elseif ($p.'(default)') { $cands.Add((Join-Path $p.'(default)' "python.exe")) }
                }
            }
        }
    }
    # py launcher and PATH
    try { $pyl = & py -3 -c "import sys;print(sys.executable)" 2>$null; if ($LASTEXITCODE -eq 0 -and $pyl) { $cands.Add($pyl.Trim()) } } catch { }
    Get-Command python.exe -All -ErrorAction SilentlyContinue | ForEach-Object { $cands.Add($_.Source) }
    # common folders
    foreach ($d in @("$env:ProgramFiles\Python3*", "$env:LOCALAPPDATA\Programs\Python\Python3*", "C:\Python3*")) {
        Get-ChildItem $d -Directory -ErrorAction SilentlyContinue | ForEach-Object { $cands.Add((Join-Path $_.FullName "python.exe")) }
    }
    $best = $null
    foreach ($c in ($cands | Select-Object -Unique)) {
        $r = Test-Python $c
        if ($r -and (-not $best -or $r.Version -gt $best.Version)) { $best = $r }
    }
    return $best
}

Step "Checking Python"
$py = Find-Python
if ($py) {
    Say "Python $($py.Version) found at $($py.Exe) - nothing to install." Green
} else {
    Say "No Python $MinPy or newer found. Installing Python $PyInstallerVersion for all users..." Yellow
    # 1) an installer placed next to this setup (works offline)
    $local = Get-ChildItem (Join-Path $Src "installer") -Filter "python-3*-amd64.exe" -ErrorAction SilentlyContinue | Select-Object -First 1
    $pyExe = $null
    if ($local) {
        $pyExe = $local.FullName
        Say "Using $($local.Name) from the installer folder."
    } else {
        # 2) winget, if this PC has it
        $winget = Get-Command winget.exe -ErrorAction SilentlyContinue
        if ($winget) {
            Say "Trying winget..."
            & winget install --id Python.Python.3.12 --exact --scope machine --silent --accept-package-agreements --accept-source-agreements | Out-Host
            $py = Find-Python
        }
        # 3) download from python.org
        if (-not $py) {
            $url = "https://www.python.org/ftp/python/$PyInstallerVersion/python-$PyInstallerVersion-amd64.exe"
            $pyExe = Join-Path $env:TEMP "python-$PyInstallerVersion-amd64.exe"
            Say "Downloading $url ..."
            [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
            Invoke-WebRequest -Uri $url -OutFile $pyExe -UseBasicParsing
        }
    }
    if (-not $py) {
        $p = Start-Process -FilePath $pyExe -ArgumentList "/quiet InstallAllUsers=1 PrependPath=1 Include_launcher=1 Include_test=0 Include_doc=0" -Wait -PassThru
        if ($p.ExitCode -ne 0) { throw "Python installer failed (exit code $($p.ExitCode))." }
        $py = Find-Python
    }
    if (-not $py) {
        throw "Python could not be installed automatically. Install Python 3.12 from python.org (tick 'Add python.exe to PATH'), then run this installer again."
    }
    Say "Python $($py.Version) installed at $($py.Exe)." Green
}

# ---------------------------------------------------------------- existing install?
$DataDir = Join-Path $InstallDir "data"
$DbFile = Join-Path $DataDir "titavend.db"
$OldVersion = (Get-Content (Join-Path $InstallDir "VERSION") -ErrorAction SilentlyContinue | Select-Object -First 1)
$IsUpdate = Test-Path $DbFile
Step ($(if ($IsUpdate) { "Updating existing install ($OldVersion -> $NewVersion)" } else { "New install" }))

$port = 8080
try { $cfg = Get-Content (Join-Path $InstallDir "config.json") -Raw -ErrorAction Stop | ConvertFrom-Json; if ($cfg.port) { $port = [int]$cfg.port } }
catch { try { $cfg = Get-Content (Join-Path $Src "config.json") -Raw | ConvertFrom-Json; if ($cfg.port) { $port = [int]$cfg.port } } catch { } }

# stop a running server so files can be replaced and the backup is consistent
function Stop-TitaVend {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task -and $task.State -eq "Running") { Stop-ScheduledTask -TaskName $TaskName; Start-Sleep -Seconds 2 }
    $pattern = [regex]::Escape($InstallDir)
    $procs = @(Get-CimInstance Win32_Process -Filter "Name like 'python%'" -ErrorAction SilentlyContinue |
        Where-Object { $_.CommandLine -match "server\.py" -and $_.CommandLine -match $pattern })
    # anything python still listening on our port (e.g. started by hand from another folder)
    $listen = @(Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)
    foreach ($procId in $listen) {
        $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$procId" -ErrorAction SilentlyContinue
        if ($pp -and $pp.Name -like "python*") { $procs += $pp }
    }
    foreach ($pp in ($procs | Sort-Object ProcessId -Unique)) {
        Say "Stopping running TiTaVEND (process $($pp.ProcessId))"
        Stop-Process -Id $pp.ProcessId -Force -ErrorAction SilentlyContinue
    }
    Start-Sleep -Seconds 1
}
Stop-TitaVend

if ($IsUpdate) {
    Step "Backing up the database before updating"
    $bk = Join-Path $DataDir "backups"
    New-Item -ItemType Directory -Force -Path $bk | Out-Null
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $dest = Join-Path $bk "titavend-$stamp-preupdate.db"
    $code = "import sqlite3,sys; s=sqlite3.connect(sys.argv[1]); d=sqlite3.connect(sys.argv[2]); s.backup(d); d.close(); s.close(); print('ok')"
    $r = (& $py.Exe -c $code $DbFile $dest) | Select-Object -Last 1
    if ($LASTEXITCODE -ne 0 -or $r -ne "ok") { throw "Could not back up the database - update stopped, nothing was changed." }
    Say "Saved $dest" Green
}

# ---------------------------------------------------------------- copy program files
Step "Copying program files"
# Program files are replaced. data\ (database, pictures, backups) and config.json are never overwritten.
$rc = Start-Process -FilePath robocopy.exe -ArgumentList @("`"$Src`"", "`"$InstallDir`"", "/E", "/NJH", "/NJS", "/NP", "/R:2", "/W:2",
        "/XD", "`"$(Join-Path $Src 'data')`"", "__pycache__", "/XF", "config.json", "install.log", "python-3*-amd64.exe") -Wait -PassThru -NoNewWindow
if ($rc.ExitCode -ge 8) { throw "Copying program files failed (robocopy code $($rc.ExitCode))." }

if (-not (Test-Path (Join-Path $InstallDir "config.json")) -and (Test-Path (Join-Path $Src "config.json"))) {
    Copy-Item (Join-Path $Src "config.json") (Join-Path $InstallDir "config.json")
    Say "Default config.json written."
} else { Say "Kept your config.json." }

if (-not $IsUpdate) {
    if (Test-Path (Join-Path $Src "data\titavend.db")) {
        Say "Copying your data (database and tool pictures)..."
        $rc = Start-Process -FilePath robocopy.exe -ArgumentList @("`"$(Join-Path $Src 'data')`"", "`"$DataDir`"", "/E", "/NJH", "/NJS", "/NP", "/XC", "/XN", "/XO") -Wait -PassThru -NoNewWindow
        if ($rc.ExitCode -ge 8) { throw "Copying data failed (robocopy code $($rc.ExitCode))." }
    } else {
        New-Item -ItemType Directory -Force -Path $DataDir | Out-Null
        Say "No data in this package - an empty database will be created (import your Excel file with import_from_excel.bat)."
    }
} else {
    Say "Kept your data folder (database, pictures, backups) exactly as it was." Green
}

# ---------------------------------------------------------------- database upgrade check
Step "Checking the database"
$check = @"
import sys, os
sys.path.insert(0, r'$InstallDir')
os.chdir(r'$InstallDir')
from db import Database
d = Database(r'$DbFile')
print('ok' if d.integrity_ok() else 'BAD')
"@
$r = ($check | & $py.Exe -) | Select-Object -Last 1
if ($r -ne "ok") { throw "Database check failed. Restore the pre-update backup from $DataDir\backups." }
Say "Database OK (any new columns or tables were added in place)." Green

# ---------------------------------------------------------------- firewall
Step "Network access"
$ruleName = "TiTaVEND (TCP $port)"
if (-not (Get-NetFirewallRule -DisplayName $ruleName -ErrorAction SilentlyContinue)) {
    # any network profile, but only for PCs on the same local network
    New-NetFirewallRule -DisplayName $ruleName -Direction Inbound -Protocol TCP -LocalPort $port -Action Allow -Profile Any -RemoteAddress LocalSubnet | Out-Null
    Say "Firewall opened for port $port (local network only)." Green
} else { Say "Firewall rule already there." }

# ---------------------------------------------------------------- start with Windows
if (-not $NoAutostart) {
    Step "Start with Windows"
    $serverPy = Join-Path $InstallDir "server.py"
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    $same = $false
    if ($existing) {
        $a = $existing.Actions | Select-Object -First 1
        $same = ($a.Execute -eq $py.Exe) -and ($a.Arguments -like "*$serverPy*")
    }
    if ($same) {
        Say "Start-up task already set - left as is." Green
    } else {
        $action = New-ScheduledTaskAction -Execute $py.Exe -Argument "`"$serverPy`"" -WorkingDirectory $InstallDir
        $trigger = New-ScheduledTaskTrigger -AtStartup
        $principal = New-ScheduledTaskPrincipal -UserId "SYSTEM" -LogonType ServiceAccount -RunLevel Highest
        $settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -RestartCount 999 `
            -RestartInterval (New-TimeSpan -Minutes 1) -ExecutionTimeLimit ([TimeSpan]::Zero) -StartWhenAvailable
        Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Principal $principal -Settings $settings -Force | Out-Null
        Say "TiTaVEND will start automatically when this PC starts (restarts itself if it ever stops)." Green
    }
}

# ---------------------------------------------------------------- shortcut
$url = "http://localhost:$port"
$lnk = Join-Path ([Environment]::GetFolderPath("CommonDesktopDirectory")) "TiTaVEND.url"
if (-not (Test-Path $lnk)) {
    Set-Content -Path $lnk -Value "[InternetShortcut]`r`nURL=$url`r`n" -Encoding ASCII
    Say "Desktop shortcut added."
}

Set-Content -Path (Join-Path $InstallDir "VERSION") -Value $NewVersion -Encoding ASCII

# ---------------------------------------------------------------- start
if (-not $NoStart) {
    Step "Starting TiTaVEND"
    if (-not $NoAutostart) { Start-ScheduledTask -TaskName $TaskName }
    else { Start-Process -FilePath $py.Exe -ArgumentList "`"$(Join-Path $InstallDir 'server.py')`"" -WorkingDirectory $InstallDir -WindowStyle Minimized }
    $ok = $false
    for ($i = 0; $i -lt 20 -and -not $ok; $i++) {
        Start-Sleep -Seconds 1
        try { $resp = Invoke-WebRequest -Uri "$url/api/config" -UseBasicParsing -TimeoutSec 2; $ok = $resp.StatusCode -eq 200 } catch { }
    }
    if ($ok) { Say "TiTaVEND is running at $url" Green; Start-Process $url }
    else { Say "TiTaVEND did not answer yet. Check $InstallDir\install.log, or run start_titavend.bat to see any error." Yellow }
}

$ips = (Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue | Where-Object { $_.IPAddress -notlike "127.*" -and $_.IPAddress -notlike "169.254.*" }).IPAddress
Write-Host ""
Say "Done. Other PCs and tablets open:  http://$($env:COMPUTERNAME):$port" White
if ($ips) { Say ("   or by IP:  " + (($ips | ForEach-Object { "http://$($_):$port" }) -join "   ")) }
try { Stop-Transcript | Out-Null } catch { }
