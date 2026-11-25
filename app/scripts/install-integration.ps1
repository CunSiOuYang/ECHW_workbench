param(
    [Parameter(Mandatory = $true)][string]$InstallationRoot,
    [string]$Executable,
    [string]$DataRoot,
    [string]$RegistrationRoot,
    [string]$SkillsRoot,
    [switch]$Remove
)

$ErrorActionPreference = 'Stop'
$utf8 = New-Object Text.UTF8Encoding($false)
$marker = '<!-- Managed by WCCA-Agent integration/v1 -->'

function Write-Atomic($Path, $Content, [switch]$BackupUnmanagedSkill) {
    $temporary = "$Path.$PID.tmp"
    try {
        [IO.File]::WriteAllText($temporary, $Content, $utf8)
        if ([IO.File]::Exists($Path)) {
            $backup = [NullString]::Value
            if ($BackupUnmanagedSkill -and -not ([IO.File]::ReadAllText($Path, $utf8).Contains($marker))) {
                $backup = "$Path.before-wcca-$([Guid]::NewGuid().ToString('N')).bak"
            }
            [IO.File]::Replace($temporary, $Path, $backup)
            if ($backup -is [string]) { return $backup }
        } else {
            [IO.File]::Move($temporary, $Path)
        }
    } finally {
        if ([IO.File]::Exists($temporary)) { [IO.File]::Delete($temporary) }
    }
}

try {
    $InstallationRoot = [IO.Path]::GetFullPath($InstallationRoot)
    if (-not $RegistrationRoot) { $RegistrationRoot = Join-Path ([Environment]::GetFolderPath('ApplicationData')) 'WCCA-Agent' }
    if (-not $SkillsRoot) { $SkillsRoot = Join-Path ([Environment]::GetFolderPath('UserProfile')) '.copilot\skills' }
    if (-not $DataRoot) { $DataRoot = Join-Path $RegistrationRoot 'data' }
    $registryPath = Join-Path $RegistrationRoot 'runtime.json'
    $skillDirectory = Join-Path $SkillsRoot 'circuit-wcca-loop'
    $skillPath = Join-Path $skillDirectory 'SKILL.md'
    $sessionScript = Join-Path $InstallationRoot 'app\scripts\wcca-session.ps1'
    if ($Remove) {
        if ([IO.File]::Exists($registryPath)) {
            $record = [IO.File]::ReadAllText($registryPath, $utf8) | ConvertFrom-Json
            if ($record.installation_root -ne $InstallationRoot) { throw 'Another installation owns the integration; nothing was removed.' }
            if ([IO.File]::Exists($skillPath)) {
                $content = [IO.File]::ReadAllText($skillPath, $utf8)
                if ($content.Contains($marker) -and $content.Contains($sessionScript.Replace("'", "''"))) { [IO.File]::Delete($skillPath) }
            }
            [IO.File]::Delete($registryPath)
        }
        [pscustomobject]@{ result = 'REMOVED'; data_preserved = $true } | ConvertTo-Json -Compress
        return
    }
    if (-not $Executable -or -not (Test-Path -LiteralPath $Executable)) { throw 'Application executable is missing.' }
    foreach ($requiredPath in @($sessionScript, (Join-Path $InstallationRoot 'python\python.exe'), (Join-Path $InstallationRoot 'engine\main.py'))) {
        if (-not (Test-Path -LiteralPath $requiredPath)) { throw "Required runtime file is missing: $requiredPath" }
    }
    $templatePath = Join-Path $InstallationRoot 'skill-dist\circuit-wcca-loop\SKILL.md'
    $template = [IO.File]::ReadAllText($templatePath, $utf8)
    if (-not $template.Contains('__WCCA_SESSION_SCRIPT__') -or -not $template.Contains($marker)) { throw 'Skill template is incompatible with integration v1.' }
    foreach ($itemPath in @($skillDirectory, $skillPath)) {
        if ((Test-Path -LiteralPath $itemPath) -and
            ((Get-Item -LiteralPath $itemPath -Force).Attributes -band [IO.FileAttributes]::ReparsePoint)) {
            throw "WCCA does not overwrite Skill filesystem links. Move this link before installing: $itemPath"
        }
    }
    $null = [IO.Directory]::CreateDirectory($RegistrationRoot)
    $null = [IO.Directory]::CreateDirectory($skillDirectory)
    $backupPath = Write-Atomic $skillPath ($template.Replace('__WCCA_SESSION_SCRIPT__', $sessionScript.Replace("'", "''"))) -BackupUnmanagedSkill
    Write-Atomic $registryPath (@{
        schema_version = 1; protocol_version = 2; installation_root = $InstallationRoot
        data_root = [IO.Path]::GetFullPath($DataRoot); executable_path = [IO.Path]::GetFullPath($Executable)
    } | ConvertTo-Json -Compress)
    $installed = [pscustomobject]@{ result = 'INSTALLED'; skill = $skillPath; data_root = $DataRoot; backup_path = $null }
    if ($backupPath -is [string]) { $installed.backup_path = $backupPath }
    $installed | ConvertTo-Json -Compress
} catch {
    [pscustomobject]@{ result = 'ERROR'; message = $_.Exception.Message } | ConvertTo-Json -Compress
    exit 1
}