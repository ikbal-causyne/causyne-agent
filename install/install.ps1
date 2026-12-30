# Causyne Agent installer for Windows PowerShell.
# Usage: irm https://causyne.com/install.ps1 | iex
param(
    [string]$Version = $(if ($env:CAUSYNE_VERSION) { $env:CAUSYNE_VERSION } else { 'latest' }),
    [string]$Registry = $(if ($env:CAUSYNE_NPM_REGISTRY) { $env:CAUSYNE_NPM_REGISTRY } else { '' }),
    [switch]$Uninstall,
    [switch]$Purge
)
$ErrorActionPreference = 'Stop'

if (($PSVersionTable.PSVersion.Major -ge 6) -and ($IsMacOS -or $IsLinux)) {
    Write-Host '  Detected Unix environment in PowerShell; delegating to Unix installer...'
    & bash -c 'curl -fsSL https://causyne.com/install.sh | bash'
    return
}

$Stopwatch = [System.Diagnostics.Stopwatch]::StartNew()

try {
    # Enable TLS 1.2 + TLS 1.3 (12288) on Windows PowerShell 5.1+
    [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12 -bor 12288
} catch {
    try { [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12 } catch {}
}

$Package = '@causyne/agent@latest'
if ($Version -and $Version -ne 'latest') {
    $Package = "@causyne/agent@$Version"
}
$InstallRoot = Join-Path $HOME '.causyne\installation'
$RuntimeRoot = Join-Path $HOME '.causyne\runtime'
$BinDir = Join-Path $HOME '.local\bin'
$MinimumNodeMajor = 24

function Write-StepPass {
    param([string]$Message)
    Write-Host '  ' -NoNewline
    Write-Host '✔ ' -ForegroundColor Green -NoNewline
    Write-Host $Message
}

function Write-StepInfo {
    param([string]$Message)
    Write-Host '  ' -NoNewline
    Write-Host 'ℹ ' -ForegroundColor Cyan -NoNewline
    Write-Host $Message
}

function Write-StepWarn {
    param([string]$Message)
    Write-Host '  ' -NoNewline
    Write-Host '⚠ ' -ForegroundColor Yellow -NoNewline
    Write-Host $Message
}

function Get-NodeMajor {
    param([string]$NodeExe = 'node')
    try {
        $ver = (& $NodeExe --version 2>$null)
        if (-not $ver) { return 0 }
        return [int]($ver.Trim().TrimStart('v').Split('.')[0])
    } catch {
        return 0
    }
}

$Script:FoundNodeSource = ''

function Find-ExistingNode {
    $privateNode = Join-Path $RuntimeRoot 'node\node.exe'
    if ((Test-Path $privateNode) -and ((Get-NodeMajor $privateNode) -ge $MinimumNodeMajor)) {
        $privateDir = Split-Path -Parent $privateNode
        $env:Path = "$privateDir;$env:Path"
        $Script:FoundNodeSource = "private runtime ($(& $privateNode --version))"
        return $true
    }
    if ((Get-NodeMajor 'node') -ge $MinimumNodeMajor) {
        $Script:FoundNodeSource = "system PATH ($(& node --version))"
        return $true
    }
    $candidates = @(
        (Join-Path $env:ProgramFiles 'nodejs\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'Programs\nodejs\node.exe'),
        (Join-Path $HOME '.volta\bin\node.exe'),
        (Join-Path $HOME 'scoop\shims\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'fnm_multishells\current\node.exe'),
        (Join-Path $env:LOCALAPPDATA 'mise\shims\node.exe')
    )
    if ($env:NVM_SYMLINK) {
        $candidates += (Join-Path $env:NVM_SYMLINK 'node.exe')
    }
    if ($env:FNM_MULTISHELL_PATH) {
        $candidates += (Join-Path $env:FNM_MULTISHELL_PATH 'node.exe')
    }
    foreach ($candidate in $candidates) {
        if ($candidate -and (Test-Path $candidate) -and ((Get-NodeMajor $candidate) -ge $MinimumNodeMajor)) {
            $dir = Split-Path -Parent $candidate
            $env:Path = "$dir;$env:Path"
            $Script:FoundNodeSource = "$dir ($(& $candidate --version))"
            return $true
        }
    }
    return $false
}

function Install-PrivateNode {
    $arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
    $distBase = "https://nodejs.org/dist/latest-v$MinimumNodeMajor.x"
    Write-StepInfo "Node.js $MinimumNodeMajor+ was not found; provisioning private runtime (win-$arch)..."

    $tempDir = Join-Path ([System.IO.Path]::GetTempPath()) ("causyne-node-" + [System.Guid]::NewGuid().ToString('N'))
    New-Item -ItemType Directory -Path $tempDir -Force | Out-Null
    $prevProgress = $ProgressPreference
    $ProgressPreference = 'SilentlyContinue'
    try {
        $proxyParams = @{}
        $proxyUri = if ($env:HTTPS_PROXY) { $env:HTTPS_PROXY } elseif ($env:https_proxy) { $env:https_proxy } elseif ($env:HTTP_PROXY) { $env:HTTP_PROXY } elseif ($env:http_proxy) { $env:http_proxy } else { '' }
        if ($proxyUri) {
            $proxyParams['Proxy'] = $proxyUri
            $proxyParams['ProxyUseDefaultCredentials'] = $true
        }
        $shasumsText = [string](Invoke-RestMethod -Uri "$distBase/SHASUMS256.txt" -UseBasicParsing -TimeoutSec 30 @proxyParams)
        $pattern = "([0-9a-fA-F]{64})\s+(node-v$MinimumNodeMajor\.[0-9]+\.[0-9]+-win-$arch\.zip)"
        $match = [regex]::Match($shasumsText, $pattern)
        if (-not $match.Success) {
            throw "Could not resolve a compatible Node.js archive for win-$arch."
        }
        $expectedHash = $match.Groups[1].Value.ToLowerInvariant()
        $archiveName = $match.Groups[2].Value
        $zipPath = Join-Path $tempDir $archiveName

        Write-StepInfo "Downloading portable Node.js runtime archive..."
        Invoke-WebRequest -Uri "$distBase/$archiveName" -OutFile $zipPath -UseBasicParsing -TimeoutSec 300 @proxyParams
        $actualHash = (Get-FileHash -Path $zipPath -Algorithm SHA256).Hash.ToLowerInvariant()
        if ($actualHash -ne $expectedHash) {
            throw 'Node.js checksum verification failed.'
        }

        $extractDir = Join-Path $tempDir 'extracted'
        Expand-Archive -Path $zipPath -DestinationPath $extractDir -Force
        $folderName = [System.IO.Path]::GetFileNameWithoutExtension($archiveName)
        $extractedNode = Join-Path $extractDir $folderName

        New-Item -ItemType Directory -Path $RuntimeRoot -Force | Out-Null
        $targetNode = Join-Path $RuntimeRoot 'node'
        if (Test-Path $targetNode) {
            Remove-Item -Path $targetNode -Recurse -Force
        }
        Move-Item -Path $extractedNode -Destination $targetNode -Force
        $env:Path = "$targetNode;$env:Path"
        $Script:FoundNodeSource = "installed private runtime ($(& (Join-Path $targetNode 'node.exe') --version))"
    } finally {
        $ProgressPreference = $prevProgress
        if (Test-Path $tempDir) {
            Remove-Item -Path $tempDir -Recurse -Force -ErrorAction SilentlyContinue
        }
    }
}

function Install-NodeIfNeeded {
    if (Find-ExistingNode) { return }
    try {
        Install-PrivateNode
        if ((Get-NodeMajor 'node') -ge $MinimumNodeMajor) { return }
    } catch {
        Write-StepWarn "Private runtime bootstrap fallback: $($_.Exception.Message)"
    }
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-StepInfo "Installing Node.js with Windows Package Manager (winget)..."
        & winget install OpenJS.NodeJS --accept-package-agreements --accept-source-agreements --silent
        $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
    }
    if (-not (Find-ExistingNode)) {
        throw "Node.js $MinimumNodeMajor or newer is required. Install it from https://nodejs.org and run this installer again."
    }
}

function Register-CausynePath {
    $userPath = [Environment]::GetEnvironmentVariable('Path', 'User')
    $parts = @($userPath -split ';' | Where-Object { $_ })
    if ($parts -notcontains $BinDir) {
        $next = (@($parts) + $BinDir) -join ';'
        [Environment]::SetEnvironmentVariable('Path', $next, 'User')
        Write-StepInfo "Added $BinDir to User PATH."
    }
    if (($env:Path -split ';') -notcontains $BinDir) {
        $env:Path = "$BinDir;$env:Path"
    }
}

Write-Host ''
Write-Host '  ╭────────────────────────────────────────────────────────╮' -ForegroundColor Cyan
Write-Host '  │   Causyne Agent — Universal CLI Installer              │' -ForegroundColor Cyan
Write-Host '  ╰────────────────────────────────────────────────────────╯' -ForegroundColor Cyan
Write-Host ''

if ($Uninstall) {
    Write-StepInfo 'Removing Causyne Agent installation and CLI wrappers...'
    if (Test-Path $InstallRoot) { Remove-Item -Path $InstallRoot -Recurse -Force -ErrorAction SilentlyContinue }
    if (Test-Path $RuntimeRoot) { Remove-Item -Path $RuntimeRoot -Recurse -Force -ErrorAction SilentlyContinue }
    foreach ($wrapperName in @('causyne.cmd', 'causyne-agent.cmd', 'causyne', 'causyne-agent')) {
        $wrapperPath = Join-Path $BinDir $wrapperName
        if (Test-Path $wrapperPath) { Remove-Item -Path $wrapperPath -Force -ErrorAction SilentlyContinue }
    }
    if ($Purge) {
        $causyneDir = Join-Path $HOME '.causyne'
        if (Test-Path $causyneDir) { Remove-Item -Path $causyneDir -Recurse -Force -ErrorAction SilentlyContinue }
        Write-StepPass 'Removed ~/.causyne configuration and state (-Purge).'
    } else {
        Write-StepInfo 'Kept ~/.causyne configuration and sessions (pass -Purge to remove).'
    }
    Write-StepPass 'Causyne Agent uninstalled cleanly.'
    return
}

$arch = if ($env:PROCESSOR_ARCHITECTURE -eq 'ARM64' -or $env:PROCESSOR_ARCHITEW6432 -eq 'ARM64') { 'arm64' } else { 'x64' }
Write-StepPass "Platform detected: Windows ($arch)"

Install-NodeIfNeeded
Write-StepPass "Runtime ready: $Script:FoundNodeSource"

$ActiveNodeDir = Split-Path -Parent (Get-Command node).Source

New-Item -ItemType Directory -Path $InstallRoot -Force | Out-Null
New-Item -ItemType Directory -Path $BinDir -Force | Out-Null

Write-StepInfo "Installing $Package..."

if ($env:CAUSYNE_CA_BUNDLE -and (Test-Path $env:CAUSYNE_CA_BUNDLE)) {
    $env:NODE_EXTRA_CA_CERTS = $env:CAUSYNE_CA_BUNDLE
}
$npmArgs = @('install', '--global', '--prefix', $InstallRoot)
if ($Registry) { $npmArgs += @('--registry', $Registry) }
$npmArgs += @($Package, '--ignore-scripts', '--no-audit', '--no-fund')

$prevEap = $ErrorActionPreference
$ErrorActionPreference = 'Continue'
& npm.cmd @npmArgs
$npmExit = $LASTEXITCODE
$ErrorActionPreference = $prevEap
if ($npmExit -ne 0) {
    throw "npm install failed with exit code $npmExit"
}
Write-StepPass "Package installed: $Package"

$CmdWrapper = @"
@echo off
setlocal
if exist "%USERPROFILE%\.causyne\runtime\node\node.exe" (
  set "PATH=%USERPROFILE%\.causyne\runtime\node;%PATH%"
) else if exist "$ActiveNodeDir\node.exe" (
  set "PATH=$ActiveNodeDir;%PATH%"
)
set "CAUSYNE_INSTALL_ROOT=%USERPROFILE%\.causyne\installation"
set "CAUSYNE_NPM_COMMAND=npm.cmd"
if exist "%USERPROFILE%\.causyne\installation\node_modules\@causyne/agent\bin\causyne.js" (
  node "%USERPROFILE%\.causyne\installation\node_modules\@causyne\agent\bin\causyne.js" %*
) else (
  node "%USERPROFILE%\.causyne\installation\lib\node_modules\@causyne\agent\bin\causyne.js" %*
)
"@

foreach ($wrapperName in @('causyne.cmd', 'causyne-agent.cmd', 'causyne', 'causyne-agent')) {
    $wrapperPath = Join-Path $BinDir $wrapperName
    if (Test-Path $wrapperPath) {
        Remove-Item -Path $wrapperPath -Force -ErrorAction SilentlyContinue
    }
}
Set-Content -Path (Join-Path $BinDir 'causyne.cmd') -Value $CmdWrapper -Encoding Ascii
Set-Content -Path (Join-Path $BinDir 'causyne-agent.cmd') -Value $CmdWrapper -Encoding Ascii

$ActiveNodePosix = [regex]::Replace(($ActiveNodeDir -replace '\\', '/'), '^([A-Za-z]):', { param($m) '/' + $m.Groups[1].Value.ToLowerInvariant() })
$ShWrapper = @"
#!/bin/sh
INSTALL_ROOT="`$HOME/.causyne/installation"
if [ -f "`$HOME/.causyne/runtime/node/node.exe" ]; then
  export PATH="`$HOME/.causyne/runtime/node:`$PATH"
elif [ -f "${ActiveNodePosix}/node.exe" ]; then
  export PATH="${ActiveNodePosix}:`$PATH"
fi
export CAUSYNE_INSTALL_ROOT="`$INSTALL_ROOT"
export CAUSYNE_NPM_COMMAND="npm.cmd"
if [ -f "`$INSTALL_ROOT/node_modules/@causyne/agent/bin/causyne.js" ]; then
  exec node "`$INSTALL_ROOT/node_modules/@causyne/agent/bin/causyne.js" "`$@"
else
  exec node "`$INSTALL_ROOT/lib/node_modules/@causyne/agent/bin/causyne.js" "`$@"
fi
"@ -replace "`r`n", "`n"
[System.IO.File]::WriteAllText((Join-Path $BinDir 'causyne'), $ShWrapper, (New-Object System.Text.UTF8Encoding($false)))
[System.IO.File]::WriteAllText((Join-Path $BinDir 'causyne-agent'), $ShWrapper, (New-Object System.Text.UTF8Encoding($false)))

Register-CausynePath
Write-StepPass "CLI commands configured in $BinDir (causyne, causyne-agent)"

$Version = & (Join-Path $BinDir 'causyne.cmd') --version
$ElapsedSec = [math]::Round($Stopwatch.Elapsed.TotalSeconds, 1)

Write-Host ''
Write-Host "  ✨ Causyne Agent $Version installed in ${ElapsedSec}s." -ForegroundColor Green
Write-Host ''
Write-Host '  Next steps:' -ForegroundColor White
Write-Host '    1. Navigate to your project directory:  cd \path\to\project' -ForegroundColor Cyan
Write-Host '    2. Start Causyne Agent:                 causyne' -ForegroundColor Cyan
Write-Host ''
