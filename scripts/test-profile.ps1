#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Compose a throwaway DSH profile with this bundle and print the rows it patches.

.DESCRIPTION
  Creates a fresh DSH home under the OS temp directory, points DSH_HOME at it,
  composes a minimal profile that includes this bundle, and asserts that the
  plugin-manager and plugin-market rows carry the expected values. The real
  ~/.dsh is never read or written.

  Run it before publishing or after editing cordis.patch.yml.

.PARAMETER Keep
  Leave the temp DSH home in place and print its path for inspection.

.EXAMPLE
  pwsh -File scripts/test-profile.ps1
#>
[CmdletBinding()]
param(
  [string]$BundlePath = (Split-Path -Parent $PSScriptRoot),
  [string]$DshInstallDir = $env:DSH_INSTALL_DIR,
  [string]$NodeExe = $env:DSH_NODE_EXECUTABLE,
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'

$indexUrl = 'https://cdn.jsdelivr.net/npm/dsh-mirror-installer/index.json'
$registry = 'https://mirrors.cloud.tencent.com/npm/'

function Get-FullPath([string]$Path) {
  return [System.IO.Path]::GetFullPath($Path)
}

# Every path this script deletes is created under the OS temp directory by this
# run. Refuse anything else, so a wrong argument can never reach the user's
# profile or home directory.
function Assert-UnderTemp([string]$Path) {
  $full = Get-FullPath $Path
  $temp = (Get-FullPath ([System.IO.Path]::GetTempPath())).TrimEnd([System.IO.Path]::DirectorySeparatorChar)
  if (-not $full.StartsWith($temp + [System.IO.Path]::DirectorySeparatorChar, [System.StringComparison]::OrdinalIgnoreCase)) {
    throw "refusing to touch '$full': it is not under the temp directory '$temp'"
  }
  if (-not (Split-Path -Leaf $full).StartsWith('dsh-mirror-probe-')) {
    throw "refusing to touch '$full': it is not a probe directory this script created"
  }
  return $full
}

function Invoke-Dsh([string]$Bin, [string[]]$Arguments, [hashtable]$Environment) {
  $start = [System.Diagnostics.ProcessStartInfo]::new($NodeExe)
  $start.ArgumentList.Add($Bin)
  foreach ($argument in $Arguments) { $start.ArgumentList.Add($argument) }
  foreach ($key in $Environment.Keys) { $start.Environment[$key] = $Environment[$key] }
  if ([System.IO.Path]::GetFileNameWithoutExtension($NodeExe) -notin @('node', 'nodejs')) {
    $start.Environment['ELECTRON_RUN_AS_NODE'] = '1'
  }
  $start.UseShellExecute = $false
  $start.RedirectStandardOutput = $true
  $start.RedirectStandardError = $true
  $start.StandardOutputEncoding = [System.Text.Encoding]::UTF8
  $start.StandardErrorEncoding = [System.Text.Encoding]::UTF8
  $process = [System.Diagnostics.Process]::Start($start)
  $stderr = $process.StandardError.ReadToEndAsync()
  $stdout = $process.StandardOutput.ReadToEnd()
  $process.WaitForExit()
  return [pscustomobject]@{ Exit = $process.ExitCode; Out = $stdout; Err = $stderr.Result }
}

$BundlePath = Get-FullPath $BundlePath
if (-not (Test-Path -LiteralPath (Join-Path $BundlePath 'package.json'))) {
  throw "not a package directory: $BundlePath"
}
if ([string]::IsNullOrWhiteSpace($DshInstallDir) -or [string]::IsNullOrWhiteSpace($NodeExe)) {
  throw 'DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE must be set (run this from a DSH shell), or pass -DshInstallDir and -NodeExe'
}
$bin = Join-Path $DshInstallDir 'lib\bin.js'
# Paths inside app.asar are readable by the Electron runtime but invisible to
# PowerShell's own filesystem provider; let the run itself report a bad path.
if (-not $bin.Contains('.asar') -and -not (Test-Path -LiteralPath $bin)) { throw "dsh CLI entry not found: $bin" }
if (-not (Test-Path -LiteralPath $NodeExe)) { throw "node executable not found: $NodeExe" }

# Pack dry-run gives the exact file set npm would publish, so the probe tests
# the package rather than the checkout.
$packJson = & npm pack --dry-run --json --ignore-scripts $BundlePath
if ($LASTEXITCODE -ne 0 -or [string]::IsNullOrWhiteSpace(($packJson -join ''))) { throw 'npm pack --dry-run failed' }
$publishedFiles = ($packJson | ConvertFrom-Json)[0].files.path

$probe = Assert-UnderTemp (Join-Path ([System.IO.Path]::GetTempPath().TrimEnd([System.IO.Path]::DirectorySeparatorChar)) ('dsh-mirror-probe-' + [guid]::NewGuid().ToString('N')))
$profileDir = Join-Path $probe 'profiles\probe'
$moduleDir = Join-Path $profileDir 'node_modules\dsh-mirror-installer'

try {
  New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
  foreach ($path in $publishedFiles) {
    $source = Join-Path $BundlePath $path
    if ((Get-Item -LiteralPath $source).PSIsContainer) { continue }
    $destination = Join-Path $moduleDir $path
    New-Item -ItemType Directory -Path (Split-Path -Parent $destination) -Force | Out-Null
    Copy-Item -LiteralPath $source -Destination $destination
  }

  $manifest = [ordered]@{
    name    = 'dsh-profile-probe'
    private = $true
    dsh     = @{ profile = @{ bundles = @(
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app',
      '@deepseek-ai/dsh-experimental-plugin-market-bundle',
      'dsh-mirror-installer'
    ) } }
  }
  $manifest | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $profileDir 'package.json') -Encoding utf8
  Set-Content (Join-Path $profileDir 'cordis.yml') '[]' -Encoding utf8

  $result = Invoke-Dsh $bin @('--profile', 'probe', '--dump-config') @{ DSH_HOME = $probe }
  if ($result.Exit -ne 0) { throw "dsh --dump-config exited $($result.Exit): $($result.Err)" }
  if ($result.Err.Trim() -ne '') { throw "dsh --dump-config wrote to stderr: $($result.Err.Trim())" }

  $checks = @(
    @{ Name = 'plugin-manager registry'; Needle = "registry: $registry" },
    @{ Name = 'plugin-market index source'; Needle = "- $indexUrl" }
  )
  $failed = @()
  foreach ($check in $checks) {
    if ($result.Out.Contains($check.Needle)) {
      Write-Output "ok   $($check.Name)"
    } else {
      Write-Output "FAIL $($check.Name): composed config lacks '$($check.Needle)'"
      $failed += $check.Name
    }
  }
  if ($failed.Count -gt 0) { throw "composed profile is wrong: $($failed -join ', ')" }
  Write-Output "ok   composed profile (plugin-manager and plugin-market patched)"
} finally {
  if ($Keep) {
    Write-Output "kept $probe"
  } elseif (Test-Path -LiteralPath $probe) {
    $verified = Assert-UnderTemp $probe
    Remove-Item -LiteralPath $verified -Recurse -Force
    Write-Output "removed $verified"
  }
}
