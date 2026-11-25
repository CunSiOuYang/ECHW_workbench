param(
    [ValidateSet('Prepare', 'Inspect', 'Confirm', 'Watch', 'Claim', 'Progress', 'Document', 'ImageDetails', 'SubmitDrawing')][string]$Mode = 'Prepare',
    [Alias('Home')][string]$InstallationRoot,
    [string]$DataRoot,
    [string]$SessionId,
    [switch]$CopilotConfirmed,
    [ValidateRange(0, 15)][int]$WaitSeconds = 10,
    [ValidateRange(1, 28800)][int]$WatchSeconds = 28800,
    [string]$RequestId,
    [string]$DispatchId,
    [string]$ClaimId,
    [ValidateSet(1, 2)][int]$Round = 1,
    [ValidateSet('accepted', 'reading_sources', 'source_complete', 'linking_bom', 'building_model', 'publishing', 'error')][string]$Stage = 'accepted',
    [string]$SourceId,
    [string]$Message,
    [string]$Url,
    [string]$AlternateUrl,
    [string]$Pages,
    [string]$Search
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false)
$mutex = $null
$ownsMutex = $false

function Write-Notification($Value) {
    $json = $Value | ConvertTo-Json -Depth 8 -Compress
    [regex]::Replace($json, '[^\x00-\x7f]', [Text.RegularExpressions.MatchEvaluator]{
        param($Match)
        '\u' + ([int][char]$Match.Value[0]).ToString('x4')
    })
}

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
        for ($attempt = 0; $attempt -lt 20; $attempt++) {
            try {
                if ([IO.File]::Exists($Path)) { [IO.File]::Replace($temporary, $Path, [NullString]::Value) }
                else { [IO.File]::Move($temporary, $Path) }
                return
            } catch {
                $cause = $_.Exception
                while ($cause.InnerException) { $cause = $cause.InnerException }
                $code = $cause.HResult -band 0xffff
                if ($attempt -eq 19 -or $code -notin @(5, 32, 33, 80, 183, 1175, 1176)) { throw }
                [Threading.Thread]::Sleep(10)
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

function Test-TaskLease($Request, $Status) {
    $lease = $Status.task_lease
    if (-not $lease -or $Status.session_id -ne $Request.session_id -or
        $lease.session_id -ne $Request.session_id -or $lease.owner_pid -ne $Request.owner_pid -or
        $lease.owner_started_at -ne $Request.owner_started_at -or
        $lease.request_file -notmatch '^[0-9a-f]{12}\.request\.json$' -or
        ([DateTimeOffset]$lease.updated_at) -lt ([DateTimeOffset]$Request.created_at) -or
        ([DateTimeOffset]$lease.updated_at) -gt [DateTimeOffset]::UtcNow.AddSeconds(5)) { return $false }
    if ($lease.lifetime -eq 'session') { return $null -eq $lease.expires_at }
    return $lease.expires_at -and ([DateTimeOffset]$lease.expires_at) -gt [DateTimeOffset]::UtcNow -and
        (([DateTimeOffset]$lease.expires_at) - ([DateTimeOffset]$lease.updated_at)).TotalSeconds -le 900
}

function Get-AcceptanceDeadline($Progress) {
    if ($null -ne $Progress.acceptance_deadline_at) { return [DateTimeOffset]$Progress.acceptance_deadline_at }
    return ([DateTimeOffset]$Progress.started_at).AddSeconds(120)
}

function Get-DispatchRejection($Request, $Monitor, $TaskPath) {
    if (-not $Request) { return 'STOPPED' }
    if ($Monitor.session_id -ne $SessionId -or
        $Monitor.task_progress.request_id -ne $RequestId -or $Monitor.task_progress.dispatch_id -ne $DispatchId -or
        -not [IO.File]::Exists($TaskPath)) { return 'STALE_TASK' }
    if ($Monitor.task_progress.error_code -eq 'CLAIM_EXPIRED') { return 'CLAIM_EXPIRED' }
    if ($Monitor.system_state -ne 'extracting' -or
        $Monitor.task_lease.request_file -ne ($RequestId + '.request.json') -or
        -not (Test-TaskLease $Request $Monitor)) { return 'TASK_INACTIVE' }
}

function Write-DispatchRejection($Result) {
    $reason = switch ($Result) {
        'STOPPED' { 'No matching live application session.' }
        'STALE_TASK' { 'The request was cancelled or a different dispatch is active.' }
        'CLAIM_EXPIRED' { 'The takeover deadline passed. Retry explicitly in WCCA; do not reuse this dispatch.' }
        'TASK_INACTIVE' { 'The matching dispatch is not awaiting processing or lacks a confirmed connection.' }
        'CLAIM_BUSY' { 'Another progress write still owns this lock. No claim was recorded.' }
    }
    Write-Notification @{ result = $Result; session_id = $SessionId; request_id = $RequestId
        dispatch_id = $DispatchId; message = $reason }
}

function Get-RecognitionDirectory {
    if ($RequestId -notmatch '^[0-9a-f]{12}$' -or $DispatchId -notmatch '^[0-9a-f-]{36}$') {
        throw 'Drawing recognition requires valid request and dispatch IDs.'
    }
    return (Join-Path $DataRoot ('copilot_outbox\' + $RequestId + '\.recognition\' + $DispatchId))
}

function Get-DrawingDetails($File, $Directory, $Source) {
    if (-not [IO.File]::Exists($File) -or ([IO.FileInfo]::new($File)).Length -gt 48MB) {
        throw 'Drawing image is missing or exceeds the local detail limit.'
    }
    Add-Type -AssemblyName System.Drawing
    $image = [Drawing.Bitmap]::new($File)
    try {
        $width = $image.Width
        $height = $image.Height
        if ([long]$width * $height -gt 32000000 -or
            ($Source -and ($width -ne $Source.width -or $height -ne $Source.height))) {
            throw 'Drawing image exceeds the local detail limit or does not match the saved dimensions.'
        }
        $cols = [int][Math]::Min(4, [Math]::Ceiling($width / 900.0))
        $rows = [int][Math]::Min(4, [Math]::Ceiling($height / 900.0))
        if ($cols -eq 1 -and $rows -eq 1) {
            return @{ image = $File; rect = @(0, 0, $width, $height) }
        }
        if ((Test-Path -LiteralPath $Directory) -and
            ((Get-Item -LiteralPath $Directory -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw 'Drawing detail folder is a filesystem link.'
        }
        $null = [IO.Directory]::CreateDirectory($Directory)
        for ($row = 0; $row -lt $rows; $row++) {
            $y = [int][Math]::Max(0, [Math]::Floor($row * $height / $rows) - 48)
            $bottom = [int][Math]::Min($height, [Math]::Floor(($row + 1) * $height / $rows) + 48)
            for ($col = 0; $col -lt $cols; $col++) {
                $x = [int][Math]::Max(0, [Math]::Floor($col * $width / $cols) - 48)
                $right = [int][Math]::Min($width, [Math]::Floor(($col + 1) * $width / $cols) + 48)
                $rect = [Drawing.Rectangle]::new($x, $y, ($right - $x), ($bottom - $y))
                $tile = Join-Path $Directory "$row-$col.png"
                if ((Test-Path -LiteralPath $tile) -and
                    ((Get-Item -LiteralPath $tile -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
                    throw 'Drawing detail tile is a filesystem link.'
                }
                if (-not [IO.File]::Exists($tile)) {
                    $temp = "$tile.$PID.tmp"
                    $crop = $image.Clone($rect, [Drawing.Imaging.PixelFormat]::Format32bppArgb)
                    try {
                        $crop.Save($temp, [Drawing.Imaging.ImageFormat]::Png)
                        try { [IO.File]::Move($temp, $tile) }
                        catch [IO.IOException] { if (-not [IO.File]::Exists($tile)) { throw } }
                    } finally {
                        $crop.Dispose()
                        [IO.File]::Delete($temp)
                    }
                }
                @{ image = $tile; rect = @($x, $y, $rect.Width, $rect.Height) }
            }
        }
    } finally { $image.Dispose() }
}

function Open-ProgressLock {
    $lockPath = Join-Path $inbox '.task-progress.lock'
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        try {
            return [IO.File]::Open($lockPath, [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
        } catch {
            $cause = $_.Exception
            while ($cause.InnerException) { $cause = $cause.InnerException }
            if (($cause.HResult -band 0xffff) -notin @(32, 33)) { throw }
            if ($attempt -lt 19) { [Threading.Thread]::Sleep(10) }
        }
    }
}

function Test-FailedLookup($Request, $Status) {
    return $Request.execution_mode -eq 'app-owned' -and $Status.session_id -eq $Request.session_id -and
        $Status.system_state -eq 'error' -and $Status.task_progress.stage -eq 'error' -and
        $Status.task_progress.task_type -eq 'parameter_lookup'
}

function Test-ListenerFailure($Request, $Status) {
    return $Request.execution_mode -eq 'app-owned' -and $Status.session_id -eq $Request.session_id -and
        $Status.system_state -eq 'error' -and -not $Status.task_progress
}

function Get-ConnectionState($Request, $Status = $null) {
    $confirmation = Read-Record (Join-Path $inbox '.copilot-confirmation.json')
    $confirmed = $confirmation -and $confirmation.protocol_version -eq 2 -and
        $confirmation.session_id -eq $Request.session_id -and $confirmation.confirmed_by -eq 'copilot' -and
        ([DateTimeOffset]$confirmation.confirmed_at) -ge ([DateTimeOffset]$Request.created_at) -and
        ([DateTimeOffset]$confirmation.confirmed_at) -le [DateTimeOffset]::UtcNow.AddSeconds(5)
    if (-not $confirmed) { return 'CONFIRM_REQUIRED' }
    $ack = Read-Record (Join-Path $inbox '.connection-ack.json')
    if (-not $Status) { $Status = Read-Record (Join-Path $inbox '.status.json') }
    if (-not $ack -or -not $status -or $ack.protocol_version -ne 2 -or $ack.stage -ne 'ready' -or
        $ack.session_id -ne $Request.session_id -or $status.session_id -ne $Request.session_id -or
        -not $ack.listener_id -or $ack.listener_id -ne $status.vscode_side.listener_id -or
        ([DateTimeOffset]$ack.copilot_confirmed_at) -ne ([DateTimeOffset]$confirmation.confirmed_at) -or
        ([DateTimeOffset]$ack.responded_at) -lt ([DateTimeOffset]$confirmation.confirmed_at)) { return 'AWAITING_LISTENER' }
    # This confirmed session can receive an explicit retry without redispatching the failed lookup on reconnect.
    if (Test-FailedLookup $Request $status) { return 'READY' }
    if ($status.system_state -eq 'error' -or $status.system_state -eq 'stopped') { return 'OFFLINE' }
    if ($Request.execution_mode -eq 'app-owned' -and $status.system_state -eq 'extracting') {
        if (Test-TaskLease $Request $status) {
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
    $registration = if (-not $DataRoot -or $Mode -eq 'Prepare') { Read-Record $registrationPath } else { $null }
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
    if ($Mode -eq 'Watch' -and -not $SessionId) { throw 'Watch requires an explicit session ID.' }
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
    if ($Mode -eq 'Watch') {
        if ($request.execution_mode -ne 'app-owned') { throw 'Watch requires an application-owned listener.' }
        $watchLock = $null
        $watcher = $null
        try {
            try {
                $watchLock = [IO.File]::Open((Join-Path $inbox '.conversation-watch.lock'),
                    [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
            } catch [IO.IOException] {
                Write-Notification @{ result = 'ALREADY_WATCHING'; session_id = $SessionId }
                return
            }
            $watcher = New-Object IO.FileSystemWatcher($inbox)
            $deadline = [DateTimeOffset]::UtcNow.AddSeconds($WatchSeconds)
            do {
                $current = Get-Session
                if (-not $current) {
                    Write-Notification @{ result = 'STOPPED'; session_id = $SessionId }
                    return
                }
                $monitor = Read-Record (Join-Path $inbox '.status.json')
                if (Test-ListenerFailure $current $monitor) { throw ('WCCA listener failed: ' + $monitor.message) }
                $progress = $monitor.task_progress
                $lease = $monitor.task_lease
                if ($monitor.session_id -eq $SessionId -and $monitor.system_state -eq 'extracting' -and
                    $progress.stage -eq 'awaiting_acceptance' -and $progress.request_id -match '^[0-9a-f]{12}$' -and
                    $progress.dispatch_id -and (Test-TaskLease $current $monitor) -and
                    [DateTimeOffset]::UtcNow -lt (Get-AcceptanceDeadline $progress) -and
                    $lease.request_file -eq ($progress.request_id + '.request.json')) {
                    $taskPath = Join-Path $inbox $lease.request_file
                    $received = Read-Record (Join-Path $inbox ('.' + $progress.request_id + '.progress.json'))
                    $claimed = $received.session_id -eq $SessionId -and
                        $received.dispatch_id -eq $progress.dispatch_id -and $received.claim_id
                    if (-not $claimed -and [IO.File]::Exists($taskPath) -and
                        (Get-ConnectionState $current $monitor) -eq 'PROCESSING' -and (Get-Session) -and
                        [DateTimeOffset]::UtcNow -lt (Get-AcceptanceDeadline $progress)) {
                        Write-Notification @{
                            result = 'TRIGGER'; session_id = $SessionId; request_id = $progress.request_id
                            dispatch_id = $progress.dispatch_id; request_file = $taskPath
                            installation_root = $InstallationRoot; data_root = $DataRoot
                            total_sources = $progress.total_sources
                            task_type = if ($progress.task_type) { $progress.task_type } else { (Read-Record $taskPath).type }
                            acceptance_deadline_at = (Get-AcceptanceDeadline $progress).ToString('o')
                            watch_detected_at = [DateTimeOffset]::UtcNow.ToString('o')
                        }
                        return
                    }
                }
                $remaining = [int][Math]::Max(1, ($deadline - [DateTimeOffset]::UtcNow).TotalMilliseconds)
                $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, [Math]::Min(500, $remaining))
            } while ([DateTimeOffset]::UtcNow -lt $deadline)
            Write-Notification @{ result = 'WAIT_TIMEOUT'; session_id = $SessionId }
            return
        } finally {
            if ($watcher) { $watcher.Dispose() }
            if ($watchLock) { $watchLock.Dispose() }
        }
    }
    if ($Mode -eq 'SubmitDrawing') {
        if (-not $SessionId -or -not $ClaimId) { throw 'Submitting a drawing requires its session and claim IDs.' }
        $directory = Get-RecognitionDirectory
        $candidatePath = Join-Path $directory "candidate-$Round.json"
        $decisionPath = Join-Path $directory "decision-$Round.json"
        $taskPath = Join-Path $inbox ($RequestId + '.request.json')
        $monitorPath = Join-Path $inbox '.status.json'
        if (-not [IO.File]::Exists($candidatePath)) { throw 'The atomic drawing candidate has not been submitted.' }
        $watcher = New-Object IO.FileSystemWatcher($directory)
        try {
            $deadline = [DateTimeOffset]::UtcNow.AddSeconds(15)
            do {
                $current = Get-Session
                if (-not $current) { Write-DispatchRejection 'STOPPED'; return }
                $receipt = Read-Record $decisionPath
                if ($receipt -and $receipt.session_id -eq $SessionId -and $receipt.request_id -eq $RequestId -and
                    $receipt.dispatch_id -eq $DispatchId -and $receipt.claim_id -eq $ClaimId -and $receipt.round -eq $Round) {
                    if ($receipt.result -eq 'REVIEW_REQUIRED') {
                        $rejected = Get-DispatchRejection $current (Read-Record $monitorPath) $taskPath
                        if ($rejected) { Write-DispatchRejection $rejected; return }
                    }
                    Write-Notification $receipt
                    return
                }
                $monitor = Read-Record $monitorPath
                $rejected = Get-DispatchRejection $current $monitor $taskPath
                if ($rejected) {
                    if ($monitor.system_state -eq 'error' -and $monitor.task_progress.dispatch_id -eq $DispatchId) { throw $monitor.message }
                    Write-DispatchRejection $rejected
                    return
                }
                $claim = Read-Record (Join-Path $inbox ('.' + $RequestId + '.progress.json'))
                if ($claim.session_id -ne $SessionId -or $claim.dispatch_id -ne $DispatchId -or $claim.claim_id -ne $ClaimId) {
                    throw 'Drawing candidate does not belong to the active claim.'
                }
                $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, 250)
            } while ([DateTimeOffset]::UtcNow -lt $deadline)
            throw 'The app did not return a drawing validation receipt within 15 seconds.'
        } finally { $watcher.Dispose() }
    }
    if ($Mode -eq 'ImageDetails') {
        if (-not $SessionId -or $RequestId -notmatch '^[0-9a-f]{12}$' -or -not $DispatchId -or
            -not $ClaimId -or $SourceId -notmatch '^(single|S[0-9a-f]{12})$') {
            throw 'Drawing detail requires the current session, request, dispatch, claim and source IDs.'
        }
        $taskPath = Join-Path $inbox ($RequestId + '.request.json')
        $monitorPath = Join-Path $inbox '.status.json'
        $rejected = Get-DispatchRejection $request (Read-Record $monitorPath) $taskPath
        if ($rejected) { Write-DispatchRejection $rejected; return }
        $claim = Read-Record (Join-Path $inbox ('.' + $RequestId + '.progress.json'))
        if ($claim.session_id -ne $SessionId -or $claim.request_id -ne $RequestId -or
            $claim.dispatch_id -ne $DispatchId -or $claim.claim_id -ne $ClaimId -or
            $claim.stage -in @('error', 'publishing')) {
            throw 'Drawing detail does not belong to the active task claim.'
        }
        $task = Read-Record $taskPath
        if (-not $task -or $task.fingerprint -ne $RequestId) { Write-DispatchRejection 'STALE_TASK'; return }
        $archive = Join-Path $DataRoot ('copilot_outbox\' + $RequestId)
        $source = $null
        if ($task.type -eq 'joint') {
            $manifest = Read-Record (Join-Path $archive 'task.json')
            $source = @($manifest.sources | Where-Object { $_.id -eq $SourceId }) | Select-Object -First 1
            if ($manifest.fingerprint -ne $RequestId -or -not $source -or $source.purpose -eq 'bom' -or
                $source.file -notmatch '^sources[\\/][0-9a-f]{12}\.(png|jpe?g|bmp)$') {
                throw 'Drawing detail requires a circuit source from the current task.'
            }
            $imagePath = Join-Path $archive $source.file
        } elseif (-not $task.type -and $SourceId -eq 'single' -and $task.image -eq ($RequestId + '.png')) {
            $imagePath = Join-Path $archive 'original.png'
        } else { throw 'Drawing detail requires a circuit source from the current task.' }
        $tiles = @(Get-DrawingDetails $imagePath (Join-Path $archive ('.image-details-v1-' + $SourceId)) $source)
        $rejected = Get-DispatchRejection (Get-Session) (Read-Record $monitorPath) $taskPath
        if ($rejected) { Write-DispatchRejection $rejected; return }
        Write-Notification @{ result = 'IMAGE_DETAILS'; source_id = $SourceId; tiles = $tiles }
        return
    }
    if ($Mode -eq 'Document') {
        if (-not $SessionId -or $RequestId -notmatch '^[0-9a-f]{12}$' -or -not $DispatchId -or -not $ClaimId -or -not $SourceId) {
            throw 'Document reading requires the active session, request, dispatch, claim and source IDs.'
        }
        $taskPath = Join-Path $inbox ($RequestId + '.request.json')
        $task = Read-Record $taskPath
        $monitor = Read-Record (Join-Path $inbox '.status.json')
        $claim = Read-Record (Join-Path $inbox ('.' + $RequestId + '.progress.json'))
        if ($task.type -ne 'parameter_lookup' -or $task.session_id -ne $SessionId -or
            $monitor.session_id -ne $SessionId -or $monitor.system_state -ne 'extracting' -or
            $monitor.task_progress.request_id -ne $RequestId -or $monitor.task_progress.dispatch_id -ne $DispatchId -or
            $claim.session_id -ne $SessionId -or $claim.dispatch_id -ne $DispatchId -or $claim.claim_id -ne $ClaimId -or
            $claim.stage -in @('error', 'publishing', 'building_model') -or
            $SourceId -notin @($task.sources | ForEach-Object { $_.id }) -or -not (Test-TaskLease $request $monitor)) {
            throw 'Document request does not belong to the current claimed lookup.'
        }
        $urls = @($Url, $AlternateUrl | Where-Object { $_ })
        if ($urls.Count -lt 1 -or $Search.Length -gt 200) { throw 'Document URL or search terms are invalid.' }
        foreach ($candidate in $urls) {
            $address = [uri]$candidate
            if ($address.Scheme -ne 'https' -or $address.UserInfo -or $address.Port -ne 443 -or $candidate.Length -gt 4096) { throw 'Only public HTTPS document URLs are allowed.' }
        }
        $pageNumbers = @()
        if ($Pages) {
            $pageNumbers = @($Pages.Split(',') | ForEach-Object {
                $number = 0
                if (-not [int]::TryParse($_.Trim(), [ref]$number) -or $number -lt 1 -or $number -gt 200) { throw 'Document page must be in 1..200.' }
                $number
            } | Select-Object -Unique)
        }
        if ($pageNumbers.Count -gt 8) { throw 'Read at most eight document pages per request.' }
        $directory = Join-Path $DataRoot ('parameter_lookup\' + $RequestId + '\documents')
        $null = [IO.Directory]::CreateDirectory($directory)
        $documentId = [guid]::NewGuid().ToString('N')
        $resultPath = Join-Path $directory ($documentId + '.result.json')
        Write-Record (Join-Path $directory ($documentId + '.request.json')) @{
            document_id = $documentId; session_id = $SessionId; request_id = $RequestId
            dispatch_id = $DispatchId; claim_id = $ClaimId; source_id = $SourceId
            urls = @($urls); pages = @($pageNumbers); search = [string]$Search
        }
        $watcher = New-Object IO.FileSystemWatcher($directory)
        $finished = $false
        try {
            $deadline = [DateTimeOffset]::UtcNow.AddSeconds(85)
            do {
                if (-not (Get-Session) -or -not [IO.File]::Exists($taskPath)) {
                    Write-Notification @{ result = 'STOPPED'; session_id = $SessionId; document_id = $documentId }; return
                }
                $received = Read-Record $resultPath
                if ($received -and $received.session_id -eq $SessionId -and $received.request_id -eq $RequestId -and $received.document_id -eq $documentId) {
                    $finished = $true; Write-Notification $received; return
                }
                $null = $watcher.WaitForChanged([IO.WatcherChangeTypes]::All, 250)
            } while ([DateTimeOffset]::UtcNow -lt $deadline)
            Write-Notification @{ result = 'DOCUMENT_FAILED'; code = 'DOCUMENT_WAIT_TIMEOUT'; document_id = $documentId
                message = 'Document operation did not finish within its bounded wait; continue with other sources.' }
        } finally {
            $watcher.Dispose()
            if (-not $finished -and (Get-Session) -and [IO.File]::Exists($taskPath)) {
                Write-Record (Join-Path $directory ($documentId + '.cancel.json')) @{ session_id = $SessionId; document_id = $documentId }
            }
        }
        return
    }
    if ($Mode -in @('Claim', 'Progress')) {
        if (-not $SessionId -or $RequestId -notmatch '^[0-9a-f]{12}$' -or -not $DispatchId) {
            throw 'Task progress requires explicit session, request and dispatch identities.'
        }
        $taskPath = Join-Path $inbox ($RequestId + '.request.json')
        $monitorPath = Join-Path $inbox '.status.json'
        $claimLock = Open-ProgressLock
        if (-not $claimLock) { Write-DispatchRejection 'CLAIM_BUSY'; return }
        try {
            $current = Get-Session
            $monitor = Read-Record $monitorPath
            $rejected = Get-DispatchRejection $current $monitor $taskPath
            if ($rejected) { Write-DispatchRejection $rejected; return }
            $progressPath = Join-Path $inbox ('.' + $RequestId + '.progress.json')
            $previous = Read-Record $progressPath
            $claimed = $previous.session_id -eq $SessionId -and $previous.request_id -eq $RequestId -and
                $previous.dispatch_id -eq $DispatchId -and $previous.claim_id
            if ($Mode -eq 'Claim') {
                if ($claimed) {
                    Write-Notification @{ result = 'ALREADY_CLAIMED'; request_id = $RequestId; dispatch_id = $DispatchId }
                    return
                }
                if ([DateTimeOffset]::UtcNow -ge (Get-AcceptanceDeadline $monitor.task_progress)) {
                    Write-DispatchRejection 'CLAIM_EXPIRED'; return
                }
                if ($monitor.task_progress.stage -ne 'awaiting_acceptance' -or
                    (Get-ConnectionState $current $monitor) -ne 'PROCESSING') {
                    Write-DispatchRejection 'TASK_INACTIVE'; return
                }
            } elseif (-not $claimed -or -not $ClaimId -or $previous.claim_id -ne $ClaimId) {
                throw 'Progress does not belong to the active task claim.'
            }
            $task = Read-Record $taskPath
            if (-not $task -or ($task.session_id -and $task.session_id -ne $SessionId) -or
                ($task.fingerprint -and $task.fingerprint -ne $RequestId)) { Write-DispatchRejection 'STALE_TASK'; return }
            $allowedSources = if ($task.sources) { @($task.sources | ForEach-Object { $_.id }) } else { @('single') }
            if ($SourceId -and $SourceId -notin $allowedSources) { throw 'Source is not part of this task.' }
            $completed = @($previous.completed_sources | Where-Object { $_ })
            if ($Mode -eq 'Claim') { $ClaimId = [guid]::NewGuid().ToString(); $Stage = 'accepted'; $completed = @() }
            if ($Stage -eq 'source_complete') {
                if (-not $SourceId) { throw 'Completing a source requires its exact source ID.' }
                $completed = @($completed + $SourceId | Select-Object -Unique)
            }
            if ($Stage -in @('linking_bom', 'building_model', 'publishing') -and $completed.Count -ne $allowedSources.Count) {
                throw 'All submitted sources must be completed before building or publishing the joint model.'
            }
            $monitor = Read-Record $monitorPath
            $rejected = Get-DispatchRejection (Get-Session) $monitor $taskPath
            if ($rejected) { Write-DispatchRejection $rejected; return }
            $now = [DateTimeOffset]::UtcNow
            if ($Mode -eq 'Claim' -and $now -ge (Get-AcceptanceDeadline $monitor.task_progress)) {
                Write-DispatchRejection 'CLAIM_EXPIRED'; return
            }
            $acceptedAt = if ($Mode -eq 'Claim') { $now.ToString('o') }
                elseif ($previous.accepted_at) { $previous.accepted_at } else { $previous.updated_at }
            Write-Record $progressPath @{
                protocol_version = 2; session_id = $SessionId; request_id = $RequestId
                dispatch_id = $DispatchId; claim_id = $ClaimId; stage = $Stage
                source_id = $SourceId; completed_sources = @($completed); updated_at = $now.ToString('o')
                accepted_at = $acceptedAt
                message = if ($Message) { $Message.Substring(0, [Math]::Min(500, $Message.Length)) } else { $Stage }
            }
            $receipt = @{ result = if ($Mode -eq 'Claim') { 'CLAIMED' } else { 'PROGRESS_RECORDED' }
                session_id = $SessionId; request_id = $RequestId; dispatch_id = $DispatchId; claim_id = $ClaimId
                stage = $Stage; completed = $completed.Count; total = $allowedSources.Count; accepted_at = $acceptedAt }
            if ($Mode -eq 'Claim') {
                $rejected = Get-DispatchRejection (Get-Session) (Read-Record $monitorPath) $taskPath
                if ($rejected) { Write-DispatchRejection $rejected; return }
                $receipt.request_file = $taskPath
                $receipt.installation_root = $InstallationRoot
                $receipt.data_root = $DataRoot
                $receipt.task_type = if ($task.type) { $task.type } else { 'single' }
                if ($task.recognition.version -eq 2) {
                    $directory = Get-RecognitionDirectory
                    $null = [IO.Directory]::CreateDirectory($directory)
                    $receipt.archive_dir = Join-Path $DataRoot ('copilot_outbox\' + $RequestId)
                    $receipt.candidate_dir = $directory
                    $receipt.recognition_version = 2
                }
            }
            Write-Notification $receipt
            return
        } finally { if ($claimLock) { $claimLock.Dispose() } }
    }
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
    $status = Read-Record (Join-Path $inbox '.status.json')
    if ($state -notin @('READY', 'PROCESSING', 'STOPPED') -and (Test-ListenerFailure $request $status)) {
        throw ('WCCA listener failed: ' + $status.message)
    }
    $failedLookup = $state -eq 'READY' -and (Test-FailedLookup $request $status)
    [pscustomobject]@{
        result = $state; action = $action; protocol_version = 2; session_id = $request.session_id
        task_state = $(if ($failedLookup) { 'error' } else { $null })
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