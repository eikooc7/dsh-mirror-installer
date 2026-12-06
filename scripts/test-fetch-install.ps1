#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Install a rebuilt bundle directory into a throwaway DSH profile, end to end.

.DESCRIPTION
  Proves that a directory fetch-bundle.mjs produced is something the plugin
  manager actually installs: it builds a fresh DSH home under the OS temp
  directory, adds the directory as a bundle from an absolute path, and asserts
  that the profile records it.

  The real ~/.dsh is never read or written. Only $env:DSH_HOME is assigned;
  $HOME and other automatic variables are never touched.

.PARAMETER BundleDir
  Absolute path of the directory to install, as fetch-bundle.mjs printed it.

.EXAMPLE
  pwsh -File scripts/test-fetch-install.ps1 -BundleDir C:\Temp\dsh-fetch-KannaKuron-dsh-ide-git-0.38.4
#>
[CmdletBinding()]
param(
  [Parameter(Mandatory = $true)]
  [string]$BundleDir,
  [string]$DshInstallDir = $env:DSH_INSTALL_DIR,
  [string]$NodeExe = $env:DSH_NODE_EXECUTABLE,
  [switch]$Keep
)

$ErrorActionPreference = 'Stop'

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
  if (-not (Split-Path -Leaf $full).StartsWith('dsh-fetch-probe-')) {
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

$BundleDir = Get-FullPath $BundleDir
if (-not (Test-Path -LiteralPath (Join-Path $BundleDir 'package.json'))) {
  throw "not a bundle directory: $BundleDir"
}
if ([string]::IsNullOrWhiteSpace($DshInstallDir) -or [string]::IsNullOrWhiteSpace($NodeExe)) {
  throw 'DSH_INSTALL_DIR and DSH_NODE_EXECUTABLE must be set, or pass -DshInstallDir and -NodeExe'
}
$bin = Join-Path $DshInstallDir 'lib\bin.js'
if (-not (Test-Path -LiteralPath $NodeExe)) { throw "node executable not found: $NodeExe" }

$probe = Assert-UnderTemp (Join-Path ([System.IO.Path]::GetTempPath().TrimEnd([System.IO.Path]::DirectorySeparatorChar)) ('dsh-fetch-probe-' + [guid]::NewGuid().ToString('N')))
$profileDir = Join-Path $probe 'profiles\probe'

try {
  New-Item -ItemType Directory -Path $profileDir -Force | Out-Null
  $manifest = [ordered]@{
    name    = 'dsh-profile-probe'
    private = $true
    dsh     = @{ profile = @{ bundles = @(
      '@deepseek-ai/dsh-base',
      '@deepseek-ai/dsh-web-app'
    ) } }
  }
  $manifest | ConvertTo-Json -Depth 8 | Set-Content (Join-Path $profileDir 'package.json') -Encoding utf8
  Set-Content (Join-Path $profileDir 'cordis.yml') '[]' -Encoding utf8

  $environment = @{ DSH_HOME = $probe }

  $added = Invoke-Dsh $bin @('plugin', '--profile', 'probe', 'add', $BundleDir) $environment
  Write-Output "--- dsh plugin add exited $($added.Exit) ---"
  if ($added.Out.Trim() -ne '') { Write-Output $added.Out.Trim() }
  if ($added.Err.Trim() -ne '') { Write-Output $added.Err.Trim() }
  if ($added.Exit -ne 0) { throw "dsh plugin add exited $($added.Exit)" }

  $listed = Invoke-Dsh $bin @('plugin', '--profile', 'probe', 'list') $environment
  if ($listed.Exit -ne 0) { throw "dsh plugin list exited $($listed.Exit): $($listed.Err)" }
  Write-Output '--- installed bundles ---'
  Write-Output $listed.Out.Trim()

  $recorded = Get-Content (Join-Path $profileDir 'package.json') -Raw
  $name = (Get-Content (Join-Path $BundleDir 'package.json') -Raw | ConvertFrom-Json).name
  if (-not $recorded.Contains($name)) {
    throw "the profile does not record '$name' after installing it"
  }
  Write-Output "ok   profile records $name installed from a local directory"

  $installed = Join-Path $profileDir "node_modules\$name"
  if (Test-Path -LiteralPath $installed) {
    Write-Output "ok   $name is present in the profile's node_modules"
  } else {
    throw "the profile has no node_modules\$name after installing it"
  }
} finally {
  if ($Keep) {
    Write-Output "kept $probe"
  } elseif (Test-Path -LiteralPath $probe) {
    $verified = Assert-UnderTemp $probe
    Remove-Item -LiteralPath $verified -Recurse -Force
    Write-Output "removed $verified"
  }
}
