param(
    [Parameter(Mandatory = $true)][string]$Inbox,
    [int]$MaxSeconds = 28800,
    [int]$PollMilliseconds = 2000
)

$ErrorActionPreference = 'Stop'
$Inbox = (Resolve-Path -LiteralPath $Inbox).Path
$utf8 = New-Object System.Text.UTF8Encoding($false)
$listenerId = [guid]::NewGuid().ToString()
$lock = $null
$boundSession = $null
$currentProcess = [Diagnostics.Process]::GetCurrentProcess()
try {
    $listenerStartedAt = ([DateTimeOffset]$currentProcess.StartTime).ToUniversalTime().ToString('o')
} finally {
    $currentProcess.Dispose()
}

# Windows PowerShell 5 has no File.Move overload that atomically replaces a file.
Add-Type -TypeDefinition @'
using System.Runtime.InteropServices;
public static class WccaAtomicFile {
    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    public static extern bool MoveFileEx(string existing, string replacement, uint flags);
}
'@

function Read-JsonFile($Name) {
    $stream = $null
    $reader = $null
    try {
        $stream = [IO.File]::Open((Join-Path $Inbox $Name), [IO.FileMode]::Open,
            [IO.FileAccess]::Read, ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        $reader = [IO.StreamReader]::new($stream, [Text.Encoding]::UTF8, $true)
        $text = $reader.ReadToEnd()
    } catch [IO.FileNotFoundException] {
        return $null
    } catch [IO.DirectoryNotFoundException] {
        return $null
    } finally {
        if ($reader) { $reader.Dispose() }
        elseif ($stream) { $stream.Dispose() }
    }
    if ([string]::IsNullOrWhiteSpace($text)) { throw "Empty JSON file: $Name" }
    return ($text | ConvertFrom-Json)
}

function Test-OwnerAlive($Request) {
    $ownerId = 0
    if (-not [int]::TryParse([string]$Request.owner_pid, [ref]$ownerId) -or
        $ownerId -le 0 -or -not $Request.owner_started_at) { return $false }
    $owner = $null
    try {
        $owner = [Diagnostics.Process]::GetProcessById($ownerId)
        $actual = ([DateTimeOffset]$owner.StartTime).ToUnixTimeMilliseconds()
        $expected = ([DateTimeOffset]$Request.owner_started_at).ToUnixTimeMilliseconds()
        return -not $owner.HasExited -and $actual -eq $expected
    } catch [ArgumentException] {
        return $false
    } catch [InvalidOperationException] {
        return $false
    } finally {
        if ($owner) { $owner.Dispose() }
    }
}

function Write-TextFile($Name, $Text) {
    $target = Join-Path $Inbox $Name
    $temp = "$target.$PID.tmp"
    [IO.File]::WriteAllText($temp, $Text, $utf8)
    for ($attempt = 0; $attempt -lt 20; $attempt++) {
        if ($attempt -gt 0 -and $Name -eq '.listener_alive') {
            $current = Read-JsonFile '.connection.json'
            if (-not $current -or $current.session_id -ne $boundSession -or
                $current.state -ne 'open' -or -not (Test-OwnerAlive $current)) {
                [IO.File]::Delete($temp)
                Stop-Listener 'Owning application closed while publishing heartbeat.'
                exit 0
            }
        }
        if ([WccaAtomicFile]::MoveFileEx($temp, $target, 1)) { return }
        $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
        if ($code -notin @(5, 32, 33) -or $attempt -eq 19) {
            throw [ComponentModel.Win32Exception]::new($code, "Cannot publish $Name")
        }
        if ($attempt -eq 0) { Write-Verbose "Reader is holding $Name; retrying atomic publication." }
        Start-Sleep -Milliseconds 10
    }
}

function Write-JsonFile($Name, $Value) {
    Write-TextFile $Name ($Value | ConvertTo-Json -Depth 6)
}

function Write-Status($State, $Message, $Alive, $Count) {
    Write-JsonFile '.status.json' @{
        session_id = $boundSession
        system_state = $State
        message = $Message
        backlog_count = $Count
        vscode_side = @{
            listener_id = $listenerId
            listener_pid = $PID
            listener_started_at = $listenerStartedAt
            listener_alive = $Alive
            last_heartbeat = [DateTimeOffset]::UtcNow.ToString('o')
        }
    }
}

function Stop-Listener($Message) {
    $current = Read-JsonFile '.connection.json'
    if (-not $current -or $current.session_id -eq $boundSession) {
        $count = @(Get-ChildItem -LiteralPath $Inbox -Filter '*.request.json' -File |
            Where-Object { $_.Name -match '^[0-9a-f]{12}\.request\.json$' }).Count
        Write-Status 'stopped' $Message $false $count
        [IO.File]::Delete((Join-Path $Inbox '.listener_alive'))
    }
    Write-Output ('STOPPED: ' + $Message)
    if ($boundSession) { Write-Output ('SESSION: ' + $boundSession) }
}

try {
    $lock = [IO.File]::Open((Join-Path $Inbox '.listener.lock'),
        [IO.FileMode]::OpenOrCreate, [IO.FileAccess]::ReadWrite, [IO.FileShare]::None)
    $deadline = [DateTimeOffset]::UtcNow.AddSeconds($MaxSeconds)
    $acknowledgedSession = $null
    while ([DateTimeOffset]::UtcNow -lt $deadline) {
        $requestFile = Join-Path $Inbox '.connection.json'
        $request = Read-JsonFile '.connection.json'
        if (-not $request) {
            Stop-Listener 'No active WCCA application session.'
            exit 0
        }
        if (-not $request.session_id) { throw 'Connection request has no session_id.' }
        if ($boundSession -and $request.session_id -ne $boundSession) {
            Stop-Listener 'Application session was replaced.'
            exit 0
        }
        $boundSession = $request.session_id
        if ($request.state -ne 'open' -or -not (Test-OwnerAlive $request)) {
            Stop-Listener 'Owning application closed or its process identity changed.'
            exit 0
        }
        if ($request.protocol_version -ne 2) { throw 'Restart WCCA to use startup confirmation protocol v2.' }
        Write-TextFile '.listener_alive' ([DateTimeOffset]::UtcNow.ToString('o'))
        if ($request) {
            if ($request.session_id -ne $acknowledgedSession) {
                $confirmation = Read-JsonFile '.copilot-confirmation.json'
                $confirmed = $confirmation -and $confirmation.protocol_version -eq 2 -and
                    $confirmation.session_id -eq $request.session_id -and
                    $confirmation.confirmed_by -eq 'copilot'
                if ($confirmed) {
                    $confirmedAt = [DateTimeOffset]$confirmation.confirmed_at
                    $createdAt = [DateTimeOffset]$request.created_at
                    $confirmed = $confirmedAt -ge $createdAt -and
                        $confirmedAt -le [DateTimeOffset]::UtcNow.AddSeconds(5)
                }
                if (-not $confirmed) {
                    Write-Status 'starting_up' 'Startup request dispatched; awaiting actual Copilot confirmation.' $true 0
                    Write-JsonFile '.connection-ack.json' @{
                        protocol_version = 2
                        session_id = $request.session_id
                        listener_id = $listenerId
                        stage = 'awaiting_copilot'
                        responded_at = [DateTimeOffset]::UtcNow.ToString('o')
                    }
                    Write-Output ('STARTUP: ' + $requestFile)
                    Write-Output ('SESSION: ' + $boundSession)
                    exit 0
                }
                Write-Status 'ready' 'Copilot confirmed this launch and the listener is now armed.' $true 0
                Write-JsonFile '.connection-ack.json' @{
                    protocol_version = 2
                    session_id = $request.session_id
                    listener_id = $listenerId
                    stage = 'ready'
                    copilot_confirmed_at = $confirmation.confirmed_at
                    responded_at = [DateTimeOffset]::UtcNow.ToString('o')
                }
                $acknowledgedSession = $request.session_id
            }
        }
        $pending = @(Get-ChildItem -LiteralPath $Inbox -Filter '*.request.json' -File |
            Where-Object { $_.Name -match '^[0-9a-f]{12}\.request\.json$' } |
            Sort-Object LastWriteTime, Name)
        if ($pending.Count -gt 0) {
            Write-Status 'extracting' 'Copilot is processing submitted drawings.' $true $pending.Count
            $current = Read-JsonFile '.connection.json'
            if (-not $current -or $current.session_id -ne $boundSession -or
                $current.state -ne 'open' -or -not (Test-OwnerAlive $current)) {
                Stop-Listener 'Application closed or changed while dispatching a request.'
                exit 0
            }
            Write-Output ('TRIGGER: ' + $pending[0].FullName)
            Write-Output ('SESSION: ' + $boundSession)
            exit 0
        }
        Start-Sleep -Milliseconds $PollMilliseconds
    }
    Write-Status 'starting_up' 'Listener expired; activate the WCCA skill again.' $false 0
    [IO.File]::Delete((Join-Path $Inbox '.listener_alive'))
    Write-Error 'WCCA listener timed out.' -ErrorAction Continue
    exit 1
} catch {
    if ($lock) {
        Write-Status 'error' ("Listener failed: " + $_.Exception.Message) $false 0
        [IO.File]::Delete((Join-Path $Inbox '.listener_alive'))
    }
    Write-Error $_ -ErrorAction Continue
    exit 1
} finally {
    if ($lock) { $lock.Dispose() }
}
