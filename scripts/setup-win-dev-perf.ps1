[CmdletBinding()]
param(
  [switch]$Check,
  [switch]$DryRun,
  [switch]$Apply
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

if (-not $Check -and -not $DryRun -and -not $Apply) {
  $Check = $true
}

$repoRoot = (Resolve-Path (Join-Path $PSScriptRoot '..')).Path

function Test-IsAdmin {
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $principal = New-Object Security.Principal.WindowsPrincipal($identity)
  return $principal.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Get-PnpmStorePath {
  $pnpmCmd = Get-Command pnpm -ErrorAction SilentlyContinue
  if (-not $pnpmCmd) { return $null }
  try {
    $store = (& pnpm store path 2>$null | Select-Object -Last 1)
    if ($store) { return $store.Trim() }
  } catch {
    return $null
  }
  return $null
}

function Get-ExclusionDirectories {
  $dirs = New-Object System.Collections.Generic.List[string]
  $dirs.Add($repoRoot)

  $pnpmStore = Get-PnpmStorePath
  if ($pnpmStore) { $dirs.Add($pnpmStore) }

  if ($env:LOCALAPPDATA) {
    $pwCache = Join-Path $env:LOCALAPPDATA 'ms-playwright'
    if (Test-Path $pwCache) { $dirs.Add($pwCache) }
  }

  return @($dirs | Select-Object -Unique)
}

function Get-GitLocalSetting([string]$Key) {
  $val = (& git -C $repoRoot config --local --get $Key 2>$null)
  if ($LASTEXITCODE -ne 0 -or -not $val) { return '(unset)' }
  return ($val | Select-Object -Last 1).Trim()
}

function Get-DetectedBrowsers {
  $candidates = @()
  if ($env:ProgramFiles) {
    $candidates += (Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe')
    $candidates += (Join-Path $env:ProgramFiles 'Microsoft\Edge\Application\msedge.exe')
  }
  if (${env:ProgramFiles(x86)}) {
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Google\Chrome\Application\chrome.exe')
    $candidates += (Join-Path ${env:ProgramFiles(x86)} 'Microsoft\Edge\Application\msedge.exe')
  }
  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA 'Google\Chrome\Application\chrome.exe')
  }
  return @($candidates | Where-Object { Test-Path $_ } | Select-Object -Unique)
}

$isAdmin = Test-IsAdmin
$exclusionDirs = Get-ExclusionDirectories
$gitSettings = @(
  @{ Key = 'core.fsmonitor'; Value = 'true' },
  @{ Key = 'core.untrackedCache'; Value = 'true' },
  @{ Key = 'feature.manyFiles'; Value = 'true' }
)

if ($Check) {
  $cpuThreads = [Environment]::ProcessorCount
  $ramGb = [Math]::Round((Get-CimInstance Win32_ComputerSystem).TotalPhysicalMemory / 1GB, 1)
  $browsers = Get-DetectedBrowsers
  Write-Host "=== DSMatrix Windows Dev Performance Check ==="
  Write-Host "Repo root       : $repoRoot"
  Write-Host "Hardware        : $cpuThreads CPU threads, $ramGb GB RAM"
  Write-Host "Elevated admin  : $isAdmin"
  Write-Host "Console engine  : $(if ($env:DSMATRIX_CONSOLE_E2E_ENGINE) { $env:DSMATRIX_CONSOLE_E2E_ENGINE } else { 'auto (default)' })"
  Write-Host "Detected Chrome : $(if ($browsers.Count -gt 0) { $browsers -join '; ' } else { '(none; will fallback to Electron)' })"
  Write-Host ""
  Write-Host "--- Git local performance settings ---"
  foreach ($item in $gitSettings) {
    $cur = Get-GitLocalSetting $item.Key
    Write-Host ("  {0,-22} = {1} (recommended: {2})" -f $item.Key, $cur, $item.Value)
  }
  Write-Host ""
  Write-Host "--- Recommended Windows Defender directory exclusions ---"
  $existingExclusions = @()
  $defenderReadable = $false
  try {
    $pref = Get-MpPreference -ErrorAction Stop
    if ($null -ne $pref -and $null -ne $pref.ExclusionPath) {
      $existingExclusions = @($pref.ExclusionPath)
    }
    $defenderReadable = $true
  } catch {
    $defenderReadable = $false
  }
  foreach ($dir in $exclusionDirs) {
    if ($defenderReadable) {
      $normDir = $dir.TrimEnd('\', '/')
      $covered = $existingExclusions | Where-Object {
        if ([string]::IsNullOrWhiteSpace($_)) { return $false }
        $normExcl = $_.TrimEnd('\', '/')
        [string]::Equals($normDir, $normExcl, [System.StringComparison]::OrdinalIgnoreCase) -or
          $normDir.StartsWith($normExcl + '\', [System.StringComparison]::OrdinalIgnoreCase)
      } | Select-Object -First 1
      $status = if ($covered) { "[OK] excluded via $covered" } else { "[MISSING]" }
      Write-Host "  $status  $dir"
    } else {
      Write-Host "  [ADMIN REQUIRED TO READ]  $dir"
    }
  }
  Write-Host ""
  Write-Host "Next steps:"
  Write-Host "  Preview commands : pwsh -NoProfile -File scripts/setup-win-dev-perf.ps1 -DryRun"
  Write-Host "  Apply Git config : pwsh -NoProfile -File scripts/setup-win-dev-perf.ps1 -Apply"
  Write-Host "  Apply Defender   : Run the -Apply command from an elevated Administrator PowerShell"
}

if ($DryRun) {
  Write-Host "=== DryRun: Commands to execute ==="
  foreach ($item in $gitSettings) {
    Write-Host "git -C `"$repoRoot`" config --local $($item.Key) $($item.Value)"
  }
  foreach ($dir in $exclusionDirs) {
    Write-Host "Add-MpPreference -ExclusionPath `"$dir`""
  }
}

if ($Apply) {
  Write-Host "=== Applying Git local performance settings ==="
  foreach ($item in $gitSettings) {
    & git -C $repoRoot config --local $item.Key $item.Value
    if ($LASTEXITCODE -ne 0) {
      throw "git config --local $($item.Key) failed with exit code $LASTEXITCODE"
    }
    Write-Host "  [OK] git config --local $($item.Key) $($item.Value)"
  }

  Write-Host ""
  if ($isAdmin) {
    Write-Host "=== Applying Windows Defender directory exclusions ==="
    foreach ($dir in $exclusionDirs) {
      Add-MpPreference -ExclusionPath $dir
      Write-Host "  [OK] Add-MpPreference -ExclusionPath `"$dir`""
    }
  } else {
    Write-Host "=== Windows Defender exclusions skipped (not elevated) ==="
    Write-Host "Run the following command in an Administrator PowerShell to exclude dev directories:"
    $scriptPath = Join-Path $repoRoot 'scripts\setup-win-dev-perf.ps1'
    Write-Host "  pwsh -NoProfile -File `"$scriptPath`" -Apply"
  }
}
