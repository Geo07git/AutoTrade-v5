# restart-app.ps1 - salveaza .data\, opreste instanta AutoTrade-v5 (curat prin prepare-shutdown,
#                   apoi netstat + Stop-Process), porneste instanta noua prin `npm run dev`
#                   (`tsx server.ts`) si verifica /api/health.
#
# Rulare (din radacina repo-ului):
#   powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1
#   powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1 -Status      # doar raporteaza
#   powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1 -Port 3001   # alt port
#   powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1 -NoWait      # nu astepta health
#   powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1 -NoBackup    # fara copie .data\
#   powershell -ExecutionPolicy Bypass -File scripts\restart-app.ps1 -UsePm2      # mod optional PM2 + dist/server.cjs (dezactivat implicit)
#
# De ce PM2 + fallback pe port:
#   - Cand aplicatia ruleaza sub PM2 (`ecosystem.config.cjs` -> `tradebot`, `autorestart: true`),
#     `Stop-Process` pe PID-ul listener-ului declanseaza instant repornirea automata in PM2,
#     lasand portul 3000 ocupat si riscand sa opreasca alte procese. In modul PM2, oprirea si
#     repornirea trec prin `pm2 stop` / `pm2 restart`, cu curatarea oricaror procese orfane ramase.
#   - Cand PM2 nu este instalat sau aplicatia `tradebot` nu este gestionata de PM2, scriptul
#     revine la identificarea pe PORT (`Get-NetTCPConnection`) + procesele `server.ts` din acest repo.
#   - Numele `node` NU este folosit global pentru oprire (ex. serverul MCP `okx-trade-mcp` nu e atins).
#
# Ce NU atinge NICIODATA:
#   - daemonul PM2 global (`PM2 God Daemon`) si alte aplicatii PM2 din afara repo-ului
#   - procese care nu asculta pe port si nu ruleaza server.ts / dist/server.cjs din acest repo
#   - .data\ (chei, pozitii, ordine) - doar il COPIAZA; .git\ si sursa nu sunt atinse

[CmdletBinding()]
param(
    [int]    $Port = 3000,
    [string] $Pm2AppName = 'tradebot',
    [string] $Pm2Home = '',
    [switch] $Status,
    [switch] $NoWait,
    [switch] $NoBackup,
    [switch] $NoBuild,
    [switch] $UsePm2,
    [switch] $NoPm2,
    [switch] $DetachedWorker,
    [int]    $HealthTimeoutSec = 30,
    [int]    $GracefulTimeoutSec = 12,
    [int]    $Pm2TimeoutSec = 30,
    [int]    $BuildTimeoutSec = 300,
    [int]    $BackupKeep = 10
)

$ErrorActionPreference = 'Stop'

$root = Split-Path -Parent $PSScriptRoot
if (-not (Test-Path (Join-Path $root 'package.json'))) {
    throw "Nu gasesc package.json in $root - ruleaza scriptul din radacina repo-ului."
}

function Normalize-RepoPath {
    param([string]$PathValue)
    if ([string]::IsNullOrWhiteSpace($PathValue)) { return '' }
    try {
        return [System.IO.Path]::GetFullPath($PathValue.Trim()).TrimEnd('\', '/')
    } catch {
        return $PathValue.Trim().TrimEnd('\', '/')
    }
}

function Quote-Arg {
    param([string]$Value)
    if ($null -eq $Value) { return '""' }
    if ($Value -eq '' -or $Value -match '[\s"]') {
        return '"' + ($Value -replace '"', '\"') + '"'
    }
    return $Value
}

$script:RestartLogPath = Join-Path $env:TEMP 'autotrade-restart.log'

function Write-RestartLog {
    param([string]$Message, [string]$Color = 'Gray', [switch]$SkipFileLog)
    Write-Host $Message -ForegroundColor $Color
    if ($SkipFileLog -or $Status) { return }
    try {
        $stamp = Get-Date -Format 'yyyy-MM-dd HH:mm:ss'
        Add-Content -LiteralPath $script:RestartLogPath -Value ("{0}  {1}" -f $stamp, $Message) -Encoding UTF8
    } catch {
        # log-ul este best effort
    }
}

# Ruleaza un executabil cu stdout/stderr capturate si timeout, fara sa arunce
# NativeCommandError cand procesul scrie avertismente/spinner pe stderr sub ErrorActionPreference=Stop.
function Invoke-Exe {
    param(
        [string]    $FilePath,
        [string[]]  $Arguments = @(),
        [int]       $TimeoutSec = 60,
        [hashtable] $Environment = @{},
        [string]    $WorkingDirectory = $root
    )

    $result = [pscustomobject]@{
        ExitCode = 1
        StdOut   = ''
        StdErr   = ''
        TimedOut = $false
    }

    try {
        $psi = New-Object System.Diagnostics.ProcessStartInfo
        $psi.FileName = $FilePath
        $psi.WorkingDirectory = $WorkingDirectory
        $psi.RedirectStandardOutput = $true
        $psi.RedirectStandardError = $true
        $psi.UseShellExecute = $false
        $psi.CreateNoWindow = $true
        $psi.Arguments = (($Arguments | ForEach-Object { Quote-Arg $_ }) -join ' ')

        foreach ($key in $Environment.Keys) {
            $psi.EnvironmentVariables[$key] = [string] $Environment[$key]
        }

        $proc = New-Object System.Diagnostics.Process
        $proc.StartInfo = $psi
        [void] $proc.Start()

        $stdoutTask = $proc.StandardOutput.ReadToEndAsync()
        $stderrTask = $proc.StandardError.ReadToEndAsync()

        if (-not $proc.WaitForExit($TimeoutSec * 1000)) {
            $result.TimedOut = $true
            try { $proc.Kill() } catch {}
            try { [void] $proc.WaitForExit(2000) } catch {}
        } else {
            # Asteptarea fara timeout garanteaza golirea stream-urilor asincrone.
            $proc.WaitForExit()
        }

        $result.ExitCode = if ($proc.HasExited) { $proc.ExitCode } else { 1 }
        if ($stdoutTask.Wait(2000)) { $result.StdOut = $stdoutTask.Result }
        if ($stderrTask.Wait(2000)) { $result.StdErr = $stderrTask.Result }
        $proc.Dispose()
    } catch {
        $result.StdErr = $_.Exception.Message
    }

    return $result
}

function Resolve-NodeAndNpm {
    $nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $nodeCmd) {
        $nodeCmd = Get-Command node -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    $nodeExe = if ($nodeCmd) { $nodeCmd.Source } else { $null }
    if (-not $nodeExe -and (Test-Path 'C:\Program Files\nodejs\node.exe')) {
        $nodeExe = 'C:\Program Files\nodejs\node.exe'
    }

    $npmCli = if ($nodeExe) { Join-Path (Split-Path $nodeExe) 'node_modules\npm\bin\npm-cli.js' } else { $null }
    if ($npmCli -and -not (Test-Path $npmCli)) { $npmCli = $null }

    $npmCmdObj = Get-Command npm.cmd -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $npmCmdObj) {
        $npmCmdObj = Get-Command npm -ErrorAction SilentlyContinue | Select-Object -First 1
    }
    $npmCmd = if ($npmCmdObj) { $npmCmdObj.Source } else { $null }

    return [pscustomobject]@{
        NodeExe = $nodeExe
        NpmCli  = $npmCli
        NpmCmd  = $npmCmd
    }
}

function Invoke-Npm {
    param(
        [pscustomobject] $NpmRunner,
        [string[]]       $NpmArgs,
        [int]            $TimeoutSec = 300
    )

    if ($NpmRunner.NodeExe -and $NpmRunner.NpmCli) {
        return Invoke-Exe -FilePath $NpmRunner.NodeExe -Arguments (@($NpmRunner.NpmCli) + $NpmArgs) -TimeoutSec $TimeoutSec
    }
    if ($NpmRunner.NpmCmd) {
        return Invoke-Exe -FilePath 'cmd.exe' -Arguments (@('/d', '/c', $NpmRunner.NpmCmd) + $NpmArgs) -TimeoutSec $TimeoutSec
    }
    return [pscustomobject]@{
        ExitCode = 1
        StdOut   = ''
        StdErr   = 'Nu gasesc node/npm in PATH.'
        TimedOut = $false
    }
}

function Resolve-Pm2Runner {
    param([string]$NodeExe)

    $cmdCandidates = New-Object System.Collections.Generic.List[string]
    foreach ($cmdName in @('pm2.cmd', 'pm2')) {
        $found = Get-Command $cmdName -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($found -and $found.Source) { [void] $cmdCandidates.Add($found.Source) }
    }
    if ($env:APPDATA) {
        [void] $cmdCandidates.Add((Join-Path $env:APPDATA 'npm\pm2.cmd'))
    }
    if ($env:ProgramData) {
        [void] $cmdCandidates.Add((Join-Path $env:ProgramData 'npm\pm2.cmd'))
    }
    if ($NodeExe) {
        [void] $cmdCandidates.Add((Join-Path (Split-Path $NodeExe) 'pm2.cmd'))
    }

    $pm2Cmd = $null
    $binCandidates = New-Object System.Collections.Generic.List[string]
    foreach ($candidate in $cmdCandidates) {
        if (-not [string]::IsNullOrWhiteSpace($candidate) -and (Test-Path -LiteralPath $candidate)) {
            if (-not $pm2Cmd -and $candidate -match '\.(cmd|bat)$') {
                $pm2Cmd = $candidate
            }
            $dir = Split-Path $candidate -Parent
            [void] $binCandidates.Add((Join-Path $dir 'node_modules\pm2\bin\pm2'))
        }
    }

    if ($env:APPDATA) {
        [void] $binCandidates.Add((Join-Path $env:APPDATA 'npm\node_modules\pm2\bin\pm2'))
    }
    if ($env:ProgramData) {
        [void] $binCandidates.Add((Join-Path $env:ProgramData 'npm\node_modules\pm2\bin\pm2'))
    }
    if ($NodeExe) {
        [void] $binCandidates.Add((Join-Path (Split-Path $NodeExe) 'node_modules\pm2\bin\pm2'))
    }
    [void] $binCandidates.Add((Join-Path $root 'node_modules\pm2\bin\pm2'))

    $pm2Bin = $null
    foreach ($bin in $binCandidates) {
        if (-not [string]::IsNullOrWhiteSpace($bin) -and (Test-Path -LiteralPath $bin)) {
            $pm2Bin = $bin
            break
        }
    }

    if (-not $pm2Bin -and -not $pm2Cmd) {
        return $null
    }

    return [pscustomobject]@{
        NodeExe = $NodeExe
        Pm2Bin  = $pm2Bin
        Pm2Cmd  = $pm2Cmd
    }
}

function Resolve-Pm2HomeFromDaemon {
    param([string]$ExplicitPm2Home)
    if (-not [string]::IsNullOrWhiteSpace($ExplicitPm2Home)) {
        return $ExplicitPm2Home.Trim()
    }
    if (-not [string]::IsNullOrWhiteSpace($env:PM2_HOME)) {
        return $env:PM2_HOME.Trim()
    }
    try {
        $daemons = @(Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
            Where-Object { $_.CommandLine -and $_.CommandLine -match 'PM2.*God Daemon\s+\(([^)]+)\)' })
        foreach ($d in $daemons) {
            if ($d.CommandLine -match 'PM2.*God Daemon\s+\(([^)]+)\)') {
                $candidate = $Matches[1].Trim()
                if ($candidate -and (Test-Path -LiteralPath $candidate)) {
                    return $candidate
                }
            }
        }
    } catch {}
    return ''
}

function Invoke-Pm2 {
    param(
        [pscustomobject] $Pm2Runner,
        [string[]]       $Pm2Args,
        [int]            $TimeoutSec = 30
    )

    if (-not $Pm2Runner) {
        return [pscustomobject]@{ ExitCode = 1; StdOut = ''; StdErr = 'PM2 indisponibil'; TimedOut = $false }
    }

    $envVars = @{
        PM2_NO_COLOR = '1'
        NO_COLOR     = '1'
    }
    if (-not [string]::IsNullOrWhiteSpace($script:EffectivePm2Home)) {
        $envVars['PM2_HOME'] = $script:EffectivePm2Home
    }

    if ($Pm2Runner.NodeExe -and $Pm2Runner.Pm2Bin) {
        return Invoke-Exe -FilePath $Pm2Runner.NodeExe -Arguments (@($Pm2Runner.Pm2Bin) + $Pm2Args) -TimeoutSec $TimeoutSec -Environment $envVars
    }
    if ($Pm2Runner.Pm2Cmd) {
        return Invoke-Exe -FilePath 'cmd.exe' -Arguments (@('/d', '/c', $Pm2Runner.Pm2Cmd) + $Pm2Args) -TimeoutSec $TimeoutSec -Environment $envVars
    }
    return [pscustomobject]@{ ExitCode = 1; StdOut = ''; StdErr = 'Calea PM2 nu a putut fi rezolvata'; TimedOut = $false }
}

function Get-Pm2AppInfo {
    param(
        [pscustomobject] $Pm2Runner,
        [string]         $AppName,
        [string]         $RepoRoot
    )

    if (-not $Pm2Runner) { return $null }

    $res = Invoke-Pm2 -Pm2Runner $Pm2Runner -Pm2Args @('jlist') -TimeoutSec 15
    if ($res.ExitCode -ne 0 -or [string]::IsNullOrWhiteSpace($res.StdOut)) {
        return $null
    }

    $raw = $res.StdOut.Trim()
    $startIdx = $raw.IndexOf('[')
    $endIdx = $raw.LastIndexOf(']')
    if ($startIdx -lt 0 -or $endIdx -lt $startIdx) {
        return $null
    }

    $jsonText = $raw.Substring($startIdx, ($endIdx - $startIdx + 1))
    $apps = @()
    try {
        $parsed = $jsonText | ConvertFrom-Json
        if ($null -ne $parsed) {
            $apps = @($parsed)
        }
    } catch {
        return $null
    }

    $normalizedRepo = Normalize-RepoPath $RepoRoot
    $namedMatches = @($apps | Where-Object { $_.name -eq $AppName })
    if ($namedMatches.Count -eq 0) {
        return $null
    }

    $selected = $null
    foreach ($candidate in $namedMatches) {
        $cwd = if ($candidate.pm2_env -and $candidate.pm2_env.pm_cwd) { Normalize-RepoPath ([string]$candidate.pm2_env.pm_cwd) } else { '' }
        $execPath = if ($candidate.pm2_env -and $candidate.pm2_env.pm_exec_path) { Normalize-RepoPath ([string]$candidate.pm2_env.pm_exec_path) } else { '' }
        if (($cwd -and $cwd -ieq $normalizedRepo) -or ($execPath -and $execPath.StartsWith($normalizedRepo, [System.StringComparison]::OrdinalIgnoreCase))) {
            $selected = $candidate
            break
        }
    }

    # Daca exista o singura intrare cu numele respectiv si nu are cwd/exec_path dintr-un alt repo,
    # o acceptam ca fallback sigur; altfel nu atingem o aplicatie PM2 dintr-un alt director.
    if (-not $selected -and $namedMatches.Count -eq 1) {
        $only = $namedMatches[0]
        $cwd = if ($only.pm2_env -and $only.pm2_env.pm_cwd) { Normalize-RepoPath ([string]$only.pm2_env.pm_cwd) } else { '' }
        $execPath = if ($only.pm2_env -and $only.pm2_env.pm_exec_path) { Normalize-RepoPath ([string]$only.pm2_env.pm_exec_path) } else { '' }
        if (-not $cwd -and -not $execPath) {
            $selected = $only
        }
    }

    if (-not $selected) { return $null }

    $pm2Env = $selected.pm2_env
    $scriptPath = if ($pm2Env -and $pm2Env.pm_exec_path) { [string]$pm2Env.pm_exec_path } else { '' }
    $pidVal = 0
    if ($null -ne $selected.pid) { [void][int]::TryParse([string]$selected.pid, [ref]$pidVal) }
    $restartsVal = 0
    if ($pm2Env -and $null -ne $pm2Env.restart_time) { [void][int]::TryParse([string]$pm2Env.restart_time, [ref]$restartsVal) }

    return [pscustomobject]@{
        Name           = [string]$selected.name
        PmId           = $selected.pm_id
        Pid            = $pidVal
        Status         = if ($pm2Env -and $pm2Env.status) { [string]$pm2Env.status } else { 'unknown' }
        Script         = $scriptPath
        Cwd            = if ($pm2Env -and $pm2Env.pm_cwd) { [string]$pm2Env.pm_cwd } else { '' }
        Restarts       = $restartsVal
        OutLog         = if ($pm2Env -and $pm2Env.pm_out_log_path) { [string]$pm2Env.pm_out_log_path } else { '' }
        ErrLog         = if ($pm2Env -and $pm2Env.pm_err_log_path) { [string]$pm2Env.pm_err_log_path } else { '' }
        RunsDistServer = ($scriptPath -match 'dist[/\\]server\.cjs$')
    }
}

function Get-AppListeners {
    param([int]$P)
    Get-NetTCPConnection -LocalPort $P -State Listen -ErrorAction SilentlyContinue |
        Select-Object -ExpandProperty OwningProcess -Unique
}

# Procese AutoTrade-v5 din ACEST repo (tsx server.ts sau node dist/server.cjs).
# Exclude explicit daemonul PM2 si procese externe precum okx-trade-mcp.
function Get-RepoAppProcesses {
    param([string]$RepoRoot)
    $escapedRoot = [regex]::Escape((Normalize-RepoPath $RepoRoot))
    Get-CimInstance Win32_Process -Filter "Name='node.exe'" -ErrorAction SilentlyContinue |
        Where-Object {
            $_.CommandLine -and
            $_.CommandLine -notmatch 'PM2.*God Daemon' -and
            $_.CommandLine -match '(server\.ts|dist[/\\]server\.cjs)' -and
            $_.CommandLine -match $escapedRoot
        }
}

function Get-Health {
    param([int]$P)
    try {
        return Invoke-RestMethod -Uri "http://localhost:$P/api/health" -TimeoutSec 5
    } catch {
        return $null
    }
}

# Copie de siguranta a .data\ INAINTE de orice oprire. Doar COPIE: sursa ramane neatinsa
# (nu se muta, nu se sterge). Un restart fortat in mijlocul unei scrieri poate lasa un store
# trunchiat; copia e plasa de siguranta, iar manifestul nu contine continut de fisier (fara secrete).
function Backup-Data {
    param([string]$RepoRoot, [int]$P, [int]$Keep = 10)

    $dataDir = Join-Path $RepoRoot '.data'
    if (-not (Test-Path $dataDir)) {
        Write-Host '   .data\ nu exista - nimic de salvat' -ForegroundColor DarkGray
        return $null
    }

    $backupRoot = Join-Path $env:LOCALAPPDATA 'AutoTrade-v5\data-backups'
    $target = Join-Path $backupRoot ('data-{0}' -f (Get-Date -Format 'yyyyMMdd-HHmmss'))

    $files = @(Get-ChildItem -LiteralPath $dataDir -Recurse -File -Force -ErrorAction SilentlyContinue)
    $bytes = 0
    if ($files.Count -gt 0) { $bytes = ($files | Measure-Object -Property Length -Sum).Sum }

    New-Item -ItemType Directory -Path $target -Force | Out-Null
    if ($files.Count -gt 0) {
        Copy-Item -Path (Join-Path $dataDir '*') -Destination $target -Recurse -Force -ErrorAction Stop
    }

    $health = Get-Health -P $P
    $manifest = @(
        ('created     : {0}' -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss')),
        ('source      : {0}' -f $dataDir),
        ('files       : {0}' -f $files.Count),
        ('bytes       : {0}' -f $bytes),
        ('healthOk    : {0}' -f $(if ($health -and $health.status -eq 'ok') { 'da' } else { 'nu' })),
        ('runningBots : {0}' -f $(if ($health) { $health.runningGridBots } else { 'n/a' })),
        'manifest: doar numar si dimensiune; continutul fisierelor nu se copiaza aici.'
    )
    Set-Content -LiteralPath (Join-Path $target 'MANIFEST.txt') -Value $manifest -Encoding UTF8

    $existing = @(Get-ChildItem -LiteralPath $backupRoot -Directory -ErrorAction SilentlyContinue)
    if ($existing.Count -gt $Keep) {
        Write-Host ('   ATENTIE: {0} backup-uri in {1} (peste pragul {2}) - curata-le manual; scriptul nu sterge nimic.' -f $existing.Count, $backupRoot, $Keep) -ForegroundColor Yellow
    }

    return $target
}

# Trimite POST /api/bot/prepare-shutdown pentru a scrie store-urile pe disc.
# Intoarce: 'ok', 'already-restarting' (409 cand server.ts a apelat deja flushAllStores), sau 'failed'.
function Invoke-PrepareShutdown {
    param([int]$P)

    $headers = @{}
    if ($env:BOT_CONTROL_TOKEN) { $headers['x-bot-token'] = [string] $env:BOT_CONTROL_TOKEN }

    try {
        $body = @{ reason = 'restart-app.ps1' } | ConvertTo-Json -Compress
        Invoke-RestMethod -Uri "http://localhost:$P/api/bot/prepare-shutdown" `
            -Method Post `
            -Body $body `
            -ContentType 'application/json' `
            -Headers $headers `
            -TimeoutSec 10 | Out-Null
        return 'ok'
    } catch {
        $resp = $_.Exception.Response
        $statusCode = $null
        if ($resp -and $null -ne $resp.StatusCode) {
            $statusCode = [int]$resp.StatusCode
        }
        if ($statusCode -eq 409) {
            return 'already-restarting'
        }
        Write-Host ('   flush refuzat/esuat: {0}' -f $_.Exception.Message) -ForegroundColor Yellow
        return 'failed'
    }
}

# Asteapta golirea portului dupa prepare-shutdown (folosit DOAR in modul non-PM2).
function Request-GracefulShutdown {
    param([int]$P, [int]$TimeoutSec)

    $flushState = Invoke-PrepareShutdown -P $P
    if ($flushState -eq 'failed') {
        return $false
    }
    if ($flushState -eq 'already-restarting') {
        # Cand restart-app.ps1 a fost lansat de POST /api/bot/restart-server, serverul a
        # facut deja flushAllStores(), dar nu iese singur - trecem direct la oprirea PID-ului.
        return $false
    }

    $deadline = (Get-Date).AddSeconds($TimeoutSec)
    while ((Get-Date) -lt $deadline) {
        if (@(Get-AppListeners -P $P).Count -eq 0) { return $true }
        Start-Sleep -Milliseconds 250
    }
    return $false
}

function Stop-StrayProcesses {
    param([int]$P, [string]$RepoRoot, [int]$ExcludePid = 0)

    $listeners = @(Get-AppListeners -P $P)
    foreach ($procId in $listeners) {
        if ($ExcludePid -gt 0 -and $procId -eq $ExcludePid) { continue }
        try {
            $p = Get-Process -Id $procId -ErrorAction Stop
            Write-Host ("   stop listener orfan PID {0,-7} {1}" -f $procId, $p.ProcessName) -ForegroundColor Yellow
        } catch {
            Write-Host ("   PID {0} a disparut deja" -f $procId) -ForegroundColor DarkGray
        }
        Stop-Process -Id $procId -Force -ErrorAction SilentlyContinue
    }

    $repoProcs = @(Get-RepoAppProcesses -RepoRoot $RepoRoot)
    if ($repoProcs.Count -gt 0) {
        foreach ($proc in $repoProcs) {
            if ($ExcludePid -gt 0 -and $proc.ProcessId -eq $ExcludePid) { continue }
            if ($listeners -contains $proc.ProcessId) { continue }
            Write-Host ("   stop proces orfan repo PID {0,-7}" -f $proc.ProcessId) -ForegroundColor Yellow
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
        }
    }
}

function Wait-PortFree {
    param([int]$P, [int]$TimeoutSec = 15)
    $waited = 0
    while ($waited -lt $TimeoutSec -and (Get-AppListeners -P $P).Count -gt 0) {
        Start-Sleep -Seconds 1
        $waited++
    }
    return (@(Get-AppListeners -P $P).Count -eq 0)
}

function Show-LinesTail {
    param([string]$Text, [int]$Lines = 20, [string]$Color = 'DarkGray')
    if ([string]::IsNullOrWhiteSpace($Text)) { return }
    $split = $Text -split "`r?`n"
    $start = [Math]::Max(0, $split.Count - $Lines)
    for ($i = $start; $i -lt $split.Count; $i++) {
        if ($split[$i] -ne '') {
            Write-Host ("  {0}" -f $split[$i]) -ForegroundColor $Color
        }
    }
}

function Test-IsDescendantOfAnyPid {
    param([int]$ChildPid, [int[]]$AncestorPids)
    $targets = @($AncestorPids | Where-Object { $_ -gt 0 })
    if ($targets.Count -eq 0) { return $false }

    $visited = New-Object 'System.Collections.Generic.HashSet[int]'
    $cur = $ChildPid
    for ($hop = 0; $hop -lt 16; $hop++) {
        if ($cur -le 0 -or -not $visited.Add($cur)) { break }
        if ($targets -contains $cur) { return $true }
        try {
            $procInfo = Get-CimInstance Win32_Process -Filter "ProcessId=$cur" -ErrorAction SilentlyContinue
            if (-not $procInfo) { break }
            $cur = [int]$procInfo.ParentProcessId
        } catch {
            break
        }
    }
    return $false
}

function Start-DetachedRestartWorker {
    $psExe = (Get-Process -Id $PID -ErrorAction SilentlyContinue).Path
    if ([string]::IsNullOrWhiteSpace($psExe)) { $psExe = 'powershell.exe' }

    $argParts = New-Object System.Collections.Generic.List[string]
    [void] $argParts.Add('-NoProfile')
    [void] $argParts.Add('-ExecutionPolicy')
    [void] $argParts.Add('Bypass')
    [void] $argParts.Add('-WindowStyle')
    [void] $argParts.Add('Hidden')
    [void] $argParts.Add('-File')
    [void] $argParts.Add((Quote-Arg $PSCommandPath))
    [void] $argParts.Add('-Port')
    [void] $argParts.Add([string]$Port)
    [void] $argParts.Add('-Pm2AppName')
    [void] $argParts.Add((Quote-Arg $Pm2AppName))
    if (-not [string]::IsNullOrWhiteSpace($script:EffectivePm2Home)) {
        [void] $argParts.Add('-Pm2Home')
        [void] $argParts.Add((Quote-Arg $script:EffectivePm2Home))
    }
    [void] $argParts.Add('-HealthTimeoutSec')
    [void] $argParts.Add([string]$HealthTimeoutSec)
    [void] $argParts.Add('-GracefulTimeoutSec')
    [void] $argParts.Add([string]$GracefulTimeoutSec)
    [void] $argParts.Add('-Pm2TimeoutSec')
    [void] $argParts.Add([string]$Pm2TimeoutSec)
    [void] $argParts.Add('-BuildTimeoutSec')
    [void] $argParts.Add([string]$BuildTimeoutSec)
    [void] $argParts.Add('-BackupKeep')
    [void] $argParts.Add([string]$BackupKeep)
    if ($NoWait) { [void] $argParts.Add('-NoWait') }
    if ($NoBackup) { [void] $argParts.Add('-NoBackup') }
    if ($NoBuild) { [void] $argParts.Add('-NoBuild') }
    if ($UsePm2) { [void] $argParts.Add('-UsePm2') }
    if ($NoPm2) { [void] $argParts.Add('-NoPm2') }
    [void] $argParts.Add('-DetachedWorker')

    $cmdLine = (Quote-Arg $psExe) + ' ' + ($argParts -join ' ')
    $created = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
        CommandLine      = $cmdLine
        CurrentDirectory = $root
    } -ErrorAction Stop

    if ($null -eq $created -or $created.ReturnValue -ne 0) {
        $rc = if ($created) { $created.ReturnValue } else { 'null' }
        throw "Win32_Process.Create a intors codul $rc"
    }
    return [int]$created.ProcessId
}

# ------------------------------------------------------------------ 0. stare
$script:EffectivePm2Home = Resolve-Pm2HomeFromDaemon -ExplicitPm2Home $Pm2Home
$npmRunner = Resolve-NodeAndNpm
$pm2Runner = Resolve-Pm2Runner -NodeExe $npmRunner.NodeExe
$pm2App = Get-Pm2AppInfo -Pm2Runner $pm2Runner -AppName $Pm2AppName -RepoRoot $root
$ecosystemCjs = Join-Path $root 'ecosystem.config.cjs'
$ecosystemJs = Join-Path $root 'ecosystem.config.js'
$ecosystemPath = if (Test-Path $ecosystemCjs) { $ecosystemCjs } elseif (Test-Path $ecosystemJs) { $ecosystemJs } else { $null }
$hasEcosystem = ($null -ne $ecosystemPath)
$usePm2Mode = (-not $NoPm2) -and [bool]$UsePm2

if ($UsePm2 -and -not $pm2Runner) {
    throw "Ai cerut -UsePm2, dar PM2 nu a fost gasit in sistem."
}

$listeners = @(Get-AppListeners -P $Port)
$repoProcs = @(Get-RepoAppProcesses -RepoRoot $root)

Write-Host ""
Write-RestartLog "=== AutoTrade-v5 restart ===" 'Cyan'
Write-RestartLog ("repo      : {0}" -f $root)
Write-RestartLog ("port      : {0}" -f $Port)
Write-RestartLog ("mod       : {0}" -f $(if ($usePm2Mode) { "PM2 ($Pm2AppName)" } else { 'dev direct (npm run dev / tsx server.ts)' }))
Write-RestartLog ("pm2       : {0}" -f $(if (-not $pm2Runner) { 'indisponibil' } elseif ($pm2App) { "$($pm2App.Name) [$($pm2App.Status)] pid=$($pm2App.Pid) restarts=$($pm2App.Restarts)" } else { 'nefolosit (mod dev)' }))
if ($script:EffectivePm2Home) {
    Write-RestartLog ("pm2 home  : {0}" -f $script:EffectivePm2Home)
}
if ($pm2App -and $pm2App.Script) {
    Write-Host ("pm2 script: {0}" -f $pm2App.Script)
}
Write-Host ("listener  : {0}" -f $(if ($listeners.Count) { ($listeners -join ', ') } else { 'niciunul' }))
Write-Host ("procese   : {0}" -f $(if ($repoProcs.Count) { ($repoProcs.ProcessId -join ', ') } else { 'niciunul' }))

if ($Status) {
    $h = Get-Health -P $Port
    if ($h) {
        Write-Host ""
        Write-Host "health    : ok" -ForegroundColor Green
        $h | ConvertTo-Json -Depth 3
    } else {
        Write-Host ""
        Write-Host "health    : NU raspunde pe portul $Port" -ForegroundColor Yellow
    }
    Write-Host ""
    Write-Host "(mod -Status: nu s-a oprit si nu s-a pornit nimic)" -ForegroundColor DarkGray
    exit 0
}

# Daca restart-app.ps1 a fost lansat din server (UI Restart / sync-repo), ruleaza in
# arborele de procese al serverului. Sub Windows, `pm2 stop` foloseste taskkill /T
# si ar omori chiar acest script inainte de build & restart. Il detasam prin WMI.
$treeTargets = @($listeners)
if ($pm2App -and $pm2App.Pid -gt 0) { $treeTargets += $pm2App.Pid }
if (-not $DetachedWorker -and (Test-IsDescendantOfAnyPid -ChildPid $PID -AncestorPids $treeTargets)) {
    try {
        $workerPid = Start-DetachedRestartWorker
        Write-RestartLog ("   detasat worker independent PID {0} (in afara arborelui server/PM2)" -f $workerPid) 'Green'
        exit 0
    } catch {
        Write-RestartLog ("   ATENTIE: detasarea WMI a esuat ({0}) - continui in procesul curent" -f $_.Exception.Message) 'Yellow'
    }
}

# ------------------------------------------------------------------ 0. backup .data
if ($NoBackup) {
    Write-Host ''
    Write-Host '0. backup .data\ sarit (-NoBackup)' -ForegroundColor Yellow
} else {
    Write-Host ''
    Write-Host '0. backup .data\ (copie; sursa ramane neatinsa)' -ForegroundColor Cyan
    try {
        $backupPath = Backup-Data -RepoRoot $root -P $Port -Keep $BackupKeep
        if ($backupPath) {
            Write-Host ('   {0}' -f $backupPath) -ForegroundColor Green
        }
    } catch {
        Write-Host ('   BACKUP A ESUAT: {0}' -f $_.Exception.Message) -ForegroundColor Red
        Write-Host '   Nu opresc serverul fara copie. Ruleaza din nou, sau -NoBackup daca stii exact ce faci.' -ForegroundColor Red
        exit 1
    }
}

# ------------------------------------------------------------------ 1. oprire
if ($usePm2Mode) {
    Write-Host ''
    Write-Host ("1. opresc aplicatia prin PM2 ({0})" -f $Pm2AppName) -ForegroundColor Cyan

    if ($listeners.Count -gt 0) {
        $flushState = Invoke-PrepareShutdown -P $Port
        if ($flushState -eq 'ok') {
            Write-Host '   flush store-uri pe disc: ok' -ForegroundColor Green
        } elseif ($flushState -eq 'already-restarting') {
            Write-Host '   flush store-uri deja declansat de server' -ForegroundColor DarkGray
        }
        # In modul PM2 cu autorestart=true NU asteptam golirea portului aici:
        # prepare-shutdown iese din proces si PM2 l-ar reporni imediat inainte de pm2 stop.
    }

    if ($pm2App) {
        $stopRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('stop', $Pm2AppName) -TimeoutSec $Pm2TimeoutSec
        if ($stopRes.TimedOut -or $stopRes.ExitCode -ne 0) {
            Write-Host ("   ATENTIE: pm2 stop {0} a esuat (exit={1}, timeout={2})" -f $Pm2AppName, $stopRes.ExitCode, $stopRes.TimedOut) -ForegroundColor Yellow
            Show-LinesTail -Text $stopRes.StdErr -Lines 10 -Color 'DarkRed'
        } else {
            Write-Host ("   pm2 stop {0}: ok" -f $Pm2AppName) -ForegroundColor Green
        }

        $pm2Deadline = (Get-Date).AddSeconds(15)
        while ((Get-Date) -lt $pm2Deadline) {
            $curApp = Get-Pm2AppInfo -Pm2Runner $pm2Runner -AppName $Pm2AppName -RepoRoot $root
            if (-not $curApp -or ($curApp.Status -ne 'online' -and $curApp.Status -ne 'launching' -and $curApp.Pid -le 0)) {
                break
            }
            Start-Sleep -Milliseconds 300
        }
    }

    # Curata doar eventuale procese orfane ramase pe langa PM2 (ex. dev tsx pornit separat)
    if ((Get-AppListeners -P $Port).Count -gt 0 -or (Get-RepoAppProcesses -RepoRoot $root).Count -gt 0) {
        Write-Host '   curat eventuale procese orfane ramase (fara PM2 daemon)' -ForegroundColor Yellow
        Stop-StrayProcesses -P $Port -RepoRoot $root
    }

    if (-not (Wait-PortFree -P $Port -TimeoutSec 15)) {
        Write-Host ""
        Write-Host "ATENTIE: portul $Port e inca ocupat dupa 15s chiar si dupa pm2 stop - nu continui." -ForegroundColor Red
        Write-Host "Verifica manual:  pm2 list  si  Get-NetTCPConnection -LocalPort $Port -State Listen" -ForegroundColor DarkGray
        exit 1
    }
    Write-Host "   port $Port liber" -ForegroundColor Green
} else {
    if ($listeners.Count -eq 0 -and $repoProcs.Count -eq 0 -and (-not $pm2App)) {
        Write-Host ''
        Write-Host '1. nimic de oprit - pornesc direct (npm run dev).' -ForegroundColor DarkGray
    } else {
        Write-Host ''
        Write-Host "1. opresc procesul curent pe portul $Port (mod dev, fara PM2)" -ForegroundColor Cyan

        # Intai shutdown curat (flush pe disc), abia apoi oprire PM2 rezidual / Stop-Process.
        if ($listeners.Count -gt 0) {
            if ($pm2App) {
                $flushState = Invoke-PrepareShutdown -P $Port
                if ($flushState -eq 'ok') {
                    Write-Host '   flush store-uri pe disc: ok' -ForegroundColor Green
                } elseif ($flushState -eq 'already-restarting') {
                    Write-Host '   flush store-uri deja declansat de server' -ForegroundColor DarkGray
                }
            } else {
                $graceful = $false
                try {
                    $graceful = Request-GracefulShutdown -P $Port -TimeoutSec $GracefulTimeoutSec
                } catch {
                    $graceful = $false
                }
                if ($graceful) {
                    Write-Host '   shutdown curat: store-urile sunt pe disc, procesul a iesit singur' -ForegroundColor Green
                } else {
                    Write-Host ('   fara shutdown curat in {0}s - trec la oprire fortata (datele sunt in backup)' -f $GracefulTimeoutSec) -ForegroundColor Yellow
                }
            }
        }

        # Daca a ramas o intrare PM2 ('tradebot') din configurarea anterioara, o scoatem ca sa nu
        # reporneasca automat dist/server.cjs peste portul 3000 cand oprim procesul.
        if ($pm2App) {
            Write-Host ("   elimin intrarea PM2 ramasa ({0}) ca sa revenim curat la npm run dev" -f $Pm2AppName) -ForegroundColor Yellow
            [void](Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('delete', $Pm2AppName) -TimeoutSec $Pm2TimeoutSec)
            [void](Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('save') -TimeoutSec 15)
        }

        Stop-StrayProcesses -P $Port -RepoRoot $root

        if (-not (Wait-PortFree -P $Port -TimeoutSec 15)) {
            Write-Host ""
            Write-Host "ATENTIE: portul $Port e inca ocupat dupa 15s - nu pornesc o instanta noua." -ForegroundColor Red
            Write-Host "Verifica manual:  Get-NetTCPConnection -LocalPort $Port -State Listen" -ForegroundColor DarkGray
            exit 1
        }
        Write-Host "   port $Port liber" -ForegroundColor Green
    }
}

# ------------------------------------------------------------------ 2. build (PM2 dist/server.cjs)
$distServerFile = Join-Path $root 'dist\server.cjs'
$distIndexFile = Join-Path $root 'dist\index.html'
$expectDist = $false
if ($usePm2Mode) {
    if ($pm2App -and $pm2App.RunsDistServer) {
        $expectDist = $true
    } elseif ($ecosystemPath) {
        $ecoText = Get-Content -LiteralPath $ecosystemPath -Raw -ErrorAction SilentlyContinue
        if ($ecoText -match 'dist[/\\]server\.cjs') { $expectDist = $true }
    } elseif (-not $pm2App) {
        $expectDist = $true
    }
}

$distMissing = (-not (Test-Path $distServerFile)) -or (-not (Test-Path $distIndexFile))
$needsBuild = $expectDist -and ((-not $NoBuild) -or $distMissing)

if ($needsBuild) {
    Write-Host ''
    if ($NoBuild -and $distMissing) {
        Write-Host '2. dist/server.cjs lipseste chiar daca s-a cerut -NoBuild -> rulez npm run build' -ForegroundColor Yellow
    } else {
        Write-Host '2. construiesc bundle-ul de productie (npm run build)' -ForegroundColor Cyan
    }
    $buildRes = Invoke-Npm -NpmRunner $npmRunner -NpmArgs @('run', 'build') -TimeoutSec $BuildTimeoutSec
    if ($buildRes.TimedOut -or $buildRes.ExitCode -ne 0 -or -not (Test-Path $distServerFile)) {
        Write-Host ("   ESEC npm run build (exit={0}, timeout={1}). Nu repornesc PM2 peste un build stricat." -f $buildRes.ExitCode, $buildRes.TimedOut) -ForegroundColor Red
        Show-LinesTail -Text $buildRes.StdOut -Lines 20 -Color 'DarkGray'
        Show-LinesTail -Text $buildRes.StdErr -Lines 20 -Color 'DarkRed'
        exit 1
    }
    Write-Host '   npm run build: ok' -ForegroundColor Green
} elseif ($usePm2Mode -and $NoBuild) {
    Write-Host ''
    Write-Host '2. npm run build sarit (-NoBuild; dist/server.cjs prezent)' -ForegroundColor DarkGray
}

# ------------------------------------------------------------------ 3. pornire
$outLog = Join-Path $env:TEMP 'autotrade-dev.out.log'
$errLog = Join-Path $env:TEMP 'autotrade-dev.err.log'

if ($usePm2Mode) {
    Write-Host ''
    Write-Host ("3. pornesc prin PM2 ({0})" -f $Pm2AppName) -ForegroundColor Cyan

    $pm2StartRes = $null
    if ($pm2App) {
        if (-not $pm2App.RunsDistServer -and $ecosystemPath) {
            Write-Host '   proces PM2 anterior nu rula dist/server.cjs -> reincarc din ecosystem.config.cjs' -ForegroundColor Yellow
            [void](Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('delete', $Pm2AppName) -TimeoutSec $Pm2TimeoutSec)
            $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('start', $ecosystemPath, '--only', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
        } else {
            $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('restart', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
            if ($pm2StartRes.ExitCode -ne 0 -or $pm2StartRes.TimedOut) {
                Write-Host '   pm2 restart a esuat, incerc pm2 start...' -ForegroundColor Yellow
                if ($ecosystemPath) {
                    $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('start', $ecosystemPath, '--only', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
                } else {
                    $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('start', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
                }
            }
        }
    } elseif ($ecosystemPath) {
        $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('start', $ecosystemPath, '--only', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
    } else {
        $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('start', $distServerFile, '--name', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
    }

    if ($pm2StartRes.TimedOut -or $pm2StartRes.ExitCode -ne 0) {
        Write-Host ("   ESEC pornire PM2 (exit={0}, timeout={1})." -f $pm2StartRes.ExitCode, $pm2StartRes.TimedOut) -ForegroundColor Red
        Show-LinesTail -Text $pm2StartRes.StdOut -Lines 20 -Color 'DarkGray'
        Show-LinesTail -Text $pm2StartRes.StdErr -Lines 20 -Color 'DarkRed'
        exit 1
    }

    Start-Sleep -Milliseconds 500
    $pm2AppAfter = Get-Pm2AppInfo -Pm2Runner $pm2Runner -AppName $Pm2AppName -RepoRoot $root
    if ($pm2AppAfter -and ($pm2AppAfter.Status -eq 'stopped' -or $pm2AppAfter.Status -eq 'errored') -and $ecosystemPath) {
        Write-Host ("   PM2 status={0}, incerc start curat din ecosystem.config.cjs..." -f $pm2AppAfter.Status) -ForegroundColor Yellow
        $pm2StartRes = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('start', $ecosystemPath, '--only', $Pm2AppName, '--update-env') -TimeoutSec $Pm2TimeoutSec
        Start-Sleep -Milliseconds 500
        $pm2AppAfter = Get-Pm2AppInfo -Pm2Runner $pm2Runner -AppName $Pm2AppName -RepoRoot $root
    }

    [void](Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('save') -TimeoutSec 15)

    if ($pm2AppAfter) {
        if ($pm2AppAfter.OutLog) { $outLog = $pm2AppAfter.OutLog }
        if ($pm2AppAfter.ErrLog) { $errLog = $pm2AppAfter.ErrLog }
        Write-Host ("   PM2 {0}: [{1}] PID={2}" -f $pm2AppAfter.Name, $pm2AppAfter.Status, $pm2AppAfter.Pid) -ForegroundColor Green
    } else {
        Write-Host ("   pm2 restart {0}: ok" -f $Pm2AppName) -ForegroundColor Green
    }
} else {
    Write-Host ""
    Write-Host "3. pornesc instanta noua (npm run dev)" -ForegroundColor Cyan
    Write-Host ("   log: {0}" -f $outLog) -ForegroundColor DarkGray

    $started = $null

    # npm.cmd is a shim: it asks npm-prefix.js for the prefix and can then look for
    # <repo>\node_modules\npm\bin\npm-cli.js, which does not exist -> "Cannot find module" and
    # nothing starts (observed: the app stayed down after a sync). node.exe + the global npm CLI by
    # absolute path is deterministic, so prefer it and keep npm.cmd only as a fallback.
    if ($npmRunner.NodeExe -and $npmRunner.NpmCli) {
        $started = Start-Process -FilePath $npmRunner.NodeExe `
            -ArgumentList ('"{0}" run dev' -f $npmRunner.NpmCli) `
            -WorkingDirectory $root `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError  $errLog `
            -PassThru
    } else {
        $npmTarget = if ($npmRunner.NpmCmd) { $npmRunner.NpmCmd } else { 'npm.cmd' }
        $started = Start-Process -FilePath $npmTarget `
            -ArgumentList 'run', 'dev' `
            -WorkingDirectory $root `
            -WindowStyle Hidden `
            -RedirectStandardOutput $outLog `
            -RedirectStandardError  $errLog `
            -PassThru
    }

    Write-Host ("   PID parinte {0}" -f $started.Id)
}

if ($NoWait) {
    Write-Host ""
    Write-Host "Pornit. Health nu a fost verificat (-NoWait)." -ForegroundColor Yellow
    exit 0
}

# ------------------------------------------------------------------ 4. health
Write-Host ""
Write-Host "4. astept /api/health" -ForegroundColor Cyan
$deadline = (Get-Date).AddSeconds($HealthTimeoutSec)
$health = $null
while ((Get-Date) -lt $deadline) {
    $health = Get-Health -P $Port
    if ($health -and $health.status -eq 'ok') { break }
    Start-Sleep -Seconds 2
}

Write-Host ""
if ($health -and $health.status -eq 'ok') {
    Write-Host "OK - aplicatia raspunde." -ForegroundColor Green
    $health | ConvertTo-Json -Depth 3
    Write-Host ""
    Write-Host ("ruleaza pe: http://localhost:{0}" -f $Port) -ForegroundColor Green
    exit 0
}

Write-Host ("ESEC: /api/health nu a raspuns in {0}s pe portul {1}." -f $HealthTimeoutSec, $Port) -ForegroundColor Red
if ($usePm2Mode) {
    $pm2Status = Invoke-Pm2 -Pm2Runner $pm2Runner -Pm2Args @('describe', $Pm2AppName) -TimeoutSec 10
    if ($pm2Status.StdOut) {
        Write-Host "Stare PM2:" -ForegroundColor DarkGray
        Show-LinesTail -Text $pm2Status.StdOut -Lines 15 -Color 'DarkGray'
    }
}
Write-Host ("Ultimele linii din log ({0} / {1}):" -f $outLog, $errLog) -ForegroundColor DarkGray
if ($outLog -and (Test-Path $outLog)) { Get-Content $outLog -Tail 20 | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkGray } }
if ($errLog -and (Test-Path $errLog)) { Get-Content $errLog -Tail 20 | ForEach-Object { Write-Host "  $_" -ForegroundColor DarkRed } }
exit 1
