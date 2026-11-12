param(
    [ValidateSet('Prepare', 'Inspect', 'Confirm')][string]$Mode = 'Prepare',
    [Alias('Home')][string]$InstallationRoot,
    [string]$DataRoot,
    [string]$SessionId,
    [switch]$CopilotConfirmed,
    [ValidateRange(0, 15)][int]$WaitSeconds = 10
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false)
$mutex = $null
$ownsMutex = $false

function Read-TextRecord($Path) {
    $stream = $null
    $reader = $null
    try {
        $stream = [IO.File]::Open($Path, [IO.FileMode]::Open, [IO.FileAccess]::Read,
            ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        $reader = [IO.StreamReader]::new($stream, $utf8, $true)
        return $reader.ReadToEnd()
    }
    catch [IO.FileNotFoundException] { return $null }
    catch [IO.DirectoryNotFoundException] { return $null }
    finally {
        if ($reader) { $reader.Dispose() }
        elseif ($stream) { $stream.Dispose() }
    }
}

function Read-Record($Path) {
    $text = Read-TextRecord $Path
    if ($null -eq $text) { return $null }
    return ($text | ConvertFrom-Json)
}

function Write-Record($Path, $Value) {
    $temporary = "$Path.$PID.tmp"
    [IO.File]::WriteAllText($temporary, ($Value | ConvertTo-Json -Depth 8), $utf8)
    try {
        if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
        else {
            try { [IO.File]::Move($temporary, $Path) }
            catch [IO.IOException] {
                if (-not [IO.File]::Exists($Path)) { throw }
                [IO.File]::Replace($temporary, $Path, [NullString]::Value)
            }
        }
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

function Test-ProcessIdentity($OwnerId, $StartedAt) {
    $number = 0
    if (-not [int]::TryParse([string]$OwnerId, [ref]$number) -or $number -le 0 -or -not $StartedAt) { return $false }
    $process = $null
    try {
        $process = [Diagnostics.Process]::GetProcessById($number)
        return -not $process.HasExited -and
            ([DateTimeOffset]$process.StartTime).ToUnixTimeMilliseconds() -eq
            ([DateTimeOffset]$StartedAt).ToUnixTimeMilliseconds()
    } catch [ArgumentException] { return $false }
    catch [InvalidOperationException] { return $false }
    finally { if ($process) { $process.Dispose() } }
}

function Get-Session {
    $request = Read-Record $connectionPath
    if (-not $request -or $request.protocol_version -ne 2 -or $request.state -ne 'open' -or
        -not (Test-ProcessIdentity $request.owner_pid $request.owner_started_at)) { return $null }
    if ($SessionId -and $request.session_id -ne $SessionId) { return $null }
    return $request
}

function Get-ConnectionState($Request) {
    $confirmation = Read-Record (Join-Path $inbox '.copilot-confirmation.json')
    $confirmed = $confirmation -and $confirmation.protocol_version -eq 2 -and
        $confirmation.session_id -eq $Request.session_id -and $confirmation.confirmed_by -eq 'copilot' -and
        ([DateTimeOffset]$confirmation.confirmed_at) -ge ([DateTimeOffset]$Request.created_at) -and
        ([DateTimeOffset]$confirmation.confirmed_at) -le [DateTimeOffset]::UtcNow.AddSeconds(5)
    if (-not $confirmed) { return 'CONFIRM_REQUIRED' }
    $ack = Read-Record (Join-Path $inbox '.connection-ack.json')
    $status = Read-Record (Join-Path $inbox '.status.json')
    if (-not $ack -or -not $status -or $ack.protocol_version -ne 2 -or $ack.stage -ne 'ready' -or
        $ack.session_id -ne $Request.session_id -or $status.session_id -ne $Request.session_id -or
        -not $ack.listener_id -or $ack.listener_id -ne $status.vscode_side.listener_id -or
        ([DateTimeOffset]$ack.copilot_confirmed_at) -ne ([DateTimeOffset]$confirmation.confirmed_at) -or
        ([DateTimeOffset]$ack.responded_at) -lt ([DateTimeOffset]$confirmation.confirmed_at)) { return 'AWAITING_LISTENER' }
    if ($status.system_state -eq 'error' -or $status.system_state -eq 'stopped') { return 'OFFLINE' }
    if ($Request.execution_mode -eq 'app-owned' -and $status.system_state -eq 'extracting') {
        $lease = $status.task_lease
        if ($lease -and $lease.session_id -eq $Request.session_id -and
            $lease.owner_pid -eq $Request.owner_pid -and $lease.owner_started_at -eq $Request.owner_started_at -and
            ([DateTimeOffset]$lease.updated_at) -ge ([DateTimeOffset]$Request.created_at) -and
            ([DateTimeOffset]$lease.updated_at) -le [DateTimeOffset]::UtcNow.AddSeconds(5) -and
            ([DateTimeOffset]$lease.expires_at) -gt [DateTimeOffset]::UtcNow -and
            (([DateTimeOffset]$lease.expires_at) - ([DateTimeOffset]$lease.updated_at)).TotalSeconds -le 900) {
            return 'PROCESSING'
        }
    }
    $heartbeatPath = Join-Path $inbox '.listener_alive'
    if (-not [IO.File]::Exists($heartbeatPath) -or -not $status.vscode_side.listener_alive) { return 'OFFLINE' }
    $heartbeatText = Read-TextRecord $heartbeatPath
    if ($null -eq $heartbeatText) { return 'OFFLINE' }
    $age = ([DateTimeOffset]::UtcNow - [DateTimeOffset]($heartbeatText.Trim())).TotalSeconds
    $maximum = if ($Request.execution_mode -eq 'app-owned') { 15 } else { 600 }
    if ($age -lt -5 -or $age -ge $maximum) { return 'OFFLINE' }
    if ($status.vscode_side.listener_pid -and -not (Test-ProcessIdentity $status.vscode_side.listener_pid $status.vscode_side.listener_started_at)) { return 'OFFLINE' }
    if ($status.system_state -eq 'extracting') { return 'PROCESSING' }
    if ($status.system_state -eq 'ready') { return 'READY' }
    return 'AWAITING_LISTENER'
}

try {
    $registrationDirectory = if ($env:WCCA_REGISTRY_ROOT) { $env:WCCA_REGISTRY_ROOT }
        else { Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'WCCA-Agent' }
    $registrationPath = Join-Path $registrationDirectory 'runtime.json'
    $registration = Read-Record $registrationPath
    if (-not $InstallationRoot) {
        if ($env:WCCA_HOME) { $InstallationRoot = $env:WCCA_HOME }
        else { $InstallationRoot = [IO.Path]::GetFullPath((Join-Path $PSScriptRoot '..\..')) }
    }
    $InstallationRoot = (Resolve-Path -LiteralPath $InstallationRoot).Path
    if (-not $DataRoot) {
        if ($env:WCCA_DATA) { $DataRoot = $env:WCCA_DATA }
        elseif ($registration -and $registration.installation_root -eq $InstallationRoot) { $DataRoot = $registration.data_root }
        elseif (Test-Path -LiteralPath (Join-Path $InstallationRoot 'app\node_modules\electron\dist\electron.exe')) { $DataRoot = Join-Path $InstallationRoot 'data' }
        else { $DataRoot = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'WCCA-Agent\data' }
    }
    $DataRoot = [IO.Path]::GetFullPath($DataRoot)
    $inbox = Join-Path $DataRoot 'copilot_inbox'
    $connectionPath = Join-Path $inbox '.connection.json'
    if ($Mode -eq 'Prepare' -and $SessionId) { throw 'Prepare must not be used for a delayed session event; use Inspect.' }
    $request = Get-Session
    $action = 'REUSED'
    if (-not $request -and $Mode -eq 'Prepare') {
        $digest = [Security.Cryptography.SHA256]::Create()
        try { $identity = [BitConverter]::ToString($digest.ComputeHash($utf8.GetBytes($DataRoot.ToLowerInvariant()))).Replace('-', '') }
        finally { $digest.Dispose() }
        $mutex = New-Object Threading.Mutex($false, "Local\WCCA-Start-$identity")
        try { $ownsMutex = $mutex.WaitOne(0) }
        catch [Threading.AbandonedMutexException] { $ownsMutex = $true }
        if (-not $ownsMutex) { throw 'Another WCCA startup is already in progress.' }
        $request = Get-Session
        if (-not $request) {
            $electron = Join-Path $InstallationRoot 'app\node_modules\electron\dist\electron.exe'
            if (Test-Path -LiteralPath $electron) {
                $arguments = @(('"' + (Join-Path $InstallationRoot 'app') + '"'), '--copilot-managed')
                $executable = $electron
            } else {
                $executable = if ($registration -and $registration.installation_root -eq $InstallationRoot) {
                    $registration.executable_path
                } else {
                    Join-Path ([IO.Path]::GetFullPath((Join-Path $InstallationRoot '..\..'))) 'WCCA Agent.exe'
                }
                $arguments = @('--copilot-managed')
            }
            if (-not (Test-Path -LiteralPath $executable)) { throw "Application executable missing: $executable" }
            $previousData = $env:WCCA_DATA
            $previousElectronMode = $env:ELECTRON_RUN_AS_NODE
            try {
                $env:WCCA_DATA = $DataRoot
                Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
                $application = Start-Process -FilePath $executable -ArgumentList $arguments -WorkingDirectory $InstallationRoot -PassThru
                $application.Dispose()
            } finally {
                if ($null -eq $previousData) { Remove-Item Env:WCCA_DATA -ErrorAction SilentlyContinue }
                else { $env:WCCA_DATA = $previousData }
                if ($null -ne $previousElectronMode) { $env:ELECTRON_RUN_AS_NODE = $previousElectronMode }
            }
            $action = 'STARTED'
            $watchRoot = $DataRoot
            while (-not [IO.Directory]::Exists($watchRoot)) { $watchRoot = [IO.Path]::GetDirectoryName($watchRoot) }
            $watcher = New-Object IO.FileSystemWatcher($watchRoot)
            try {
                $watcher.IncludeSubdirectories = $true
                $deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)
                do {
                    $request = Get-Session
                    if ($request) { break }
                    $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, 250)
                } while ([DateTimeOffset]::UtcNow -lt $deadline)
            } finally { $watcher.Dispose() }
            if (-not $request) { throw 'Application did not register a live session within 15 seconds.' }
        }
    }
    if (-not $request) {
        [pscustomobject]@{ result = 'STOPPED'; session_id = $SessionId; message = 'No matching live application session.' } | ConvertTo-Json -Compress
        return
    }
    if ($request.installation_root -and $request.installation_root -ne $InstallationRoot) { throw 'Application installation does not match the requested installation.' }
    $python = Join-Path $InstallationRoot 'python\python.exe'
    $engine = Join-Path $InstallationRoot 'engine\main.py'
    if (-not (Test-Path -LiteralPath $python) -or -not (Test-Path -LiteralPath $engine)) { throw 'Embedded engine installation is incomplete.' }
    $receiptPath = Join-Path $inbox '.startup-check.json'
    $receipt = Read-Record $receiptPath
    $engineInfo = Get-Item -LiteralPath $engine
    if (-not $receipt -or $receipt.session_id -ne $request.session_id -or
        $receipt.installation_root -ne $InstallationRoot -or $receipt.engine_stamp -ne $engineInfo.LastWriteTimeUtc.Ticks -or
        ([DateTimeOffset]::UtcNow - [DateTimeOffset]$receipt.checked_at).TotalSeconds -gt 300) {
        $engineProcess = New-Object Diagnostics.Process
        try {
            $engineProcess.StartInfo.FileName = $python
            $engineProcess.StartInfo.Arguments = '"' + $engine + '" --help'
            $engineProcess.StartInfo.UseShellExecute = $false
            $engineProcess.StartInfo.CreateNoWindow = $true
            $engineProcess.StartInfo.RedirectStandardOutput = $true
            $engineProcess.StartInfo.RedirectStandardError = $true
            $engineProcess.StartInfo.StandardOutputEncoding = [Text.Encoding]::UTF8
            $engineProcess.StartInfo.StandardErrorEncoding = [Text.Encoding]::UTF8
            $engineProcess.StartInfo.EnvironmentVariables['PYTHONIOENCODING'] = 'utf-8'
            $null = $engineProcess.Start()
            $standardOutput = $engineProcess.StandardOutput.ReadToEndAsync()
            $standardError = $engineProcess.StandardError.ReadToEndAsync()
            if (-not $engineProcess.WaitForExit(10000)) {
                $engineProcess.Kill()
                $null = $engineProcess.WaitForExit(3000)
                throw 'Embedded engine health check exceeded 10 seconds.'
            }
            $healthOutput = $standardOutput.Result + $standardError.Result
            if ($engineProcess.ExitCode -ne 0 -or $healthOutput -notmatch '\banalyze\b') {
                throw ('Embedded engine health check failed: ' + $healthOutput.Substring(0, [Math]::Min(500, $healthOutput.Length)))
            }
        } finally { $engineProcess.Dispose() }
        if (-not (Get-Session)) { throw 'Application closed during engine validation.' }
        Write-Record $receiptPath @{
            session_id = $request.session_id; installation_root = $InstallationRoot
            engine_stamp = $engineInfo.LastWriteTimeUtc.Ticks; checked_at = [DateTimeOffset]::UtcNow.ToString('o')
        }
    }
    $state = Get-ConnectionState $request
    if ($Mode -eq 'Confirm') {
        if (-not $CopilotConfirmed -or -not $SessionId) { throw 'Confirm requires an explicit session ID and -CopilotConfirmed.' }
        if ($state -ne 'READY' -and $state -ne 'PROCESSING') {
            $current = Get-Session
            if (-not $current -or $current.session_id -ne $request.session_id) { throw 'Application closed or changed before confirmation.' }
            Write-Record (Join-Path $inbox '.copilot-confirmation.json') @{
                protocol_version = 2; session_id = $request.session_id; confirmed_by = 'copilot'
                confirmed_at = [DateTimeOffset]::UtcNow.ToString('o')
            }
            if ($request.execution_mode -eq 'app-owned') {
                Write-Record (Join-Path $inbox '.listener-control.json') @{
                    action = 'rearm'; session_id = $request.session_id
                    owner_pid = $request.owner_pid; owner_started_at = $request.owner_started_at
                }
            }
            $deadline = [DateTimeOffset]::UtcNow.AddSeconds($WaitSeconds)
            $watcher = New-Object IO.FileSystemWatcher($inbox)
            try {
                do {
                    $current = Get-Session
                    if (-not $current) { $state = 'STOPPED'; break }
                    $state = Get-ConnectionState $current
                    if ($state -eq 'READY' -or $state -eq 'PROCESSING' -or $WaitSeconds -eq 0) { break }
                    $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, 250)
                } while ([DateTimeOffset]::UtcNow -lt $deadline)
            } finally { $watcher.Dispose() }
        }
    }
    [pscustomobject]@{
        result = $state; action = $action; protocol_version = 2; session_id = $request.session_id
        execution_mode = $request.execution_mode; owner_pid = $request.owner_pid
        installation_root = $InstallationRoot; data_root = $DataRoot; engine_health = 'PASS'
        backlog_count = @(Get-ChildItem -LiteralPath $inbox -Filter '*.request.json' -File | Where-Object { $_.Name -match '^[0-9a-f]{12}\.request\.json$' }).Count
    } | ConvertTo-Json -Compress
} catch {
    [pscustomobject]@{ result = 'ERROR'; message = $_.Exception.Message } | ConvertTo-Json -Compress
    exit 1
} finally {
    if ($ownsMutex) { $mutex.ReleaseMutex() }
    if ($mutex) { $mutex.Dispose() }
}