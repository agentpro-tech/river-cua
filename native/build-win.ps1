# RIVER CUA 4.5 — Zero-Dependency Native Windows Engine Builder
# Compiles native/river-win-core.cs -> native/build/river-win-core.exe using built-in Windows .NET 4.x csc.exe
# Works identically on Windows 10/11 x64 and ARM64 without Visual Studio or external SDKs!
$ErrorActionPreference = "Stop"

$Dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$OutDir = Join-Path $Dir "build"
if (-not (Test-Path $OutDir)) { New-Item -ItemType Directory -Path $OutDir -Force | Out-Null }

$Src = Join-Path $Dir "river-win-core.cs"
$OutExe = Join-Path $OutDir "river-win-core.exe"
$TmpExe = Join-Path $OutDir "river-win-core.new.exe"

$CscCandidates = @(
  "$env:WINDIR\Microsoft.NET\Framework64\v4.0.30319\csc.exe",
  "$env:WINDIR\Microsoft.NET\Framework\v4.0.30319\csc.exe"
)
$Csc = $CscCandidates | Where-Object { Test-Path $_ } | Select-Object -First 1
if (-not $Csc) {
  throw "river-cua: .NET Framework 4.x csc.exe not found under $env:WINDIR\Microsoft.NET"
}

$RefBase = Split-Path -Parent $Csc
$WpfDir = Join-Path $RefBase "WPF"

$Args = @(
  "/nologo",
  "/optimize+",
  "/target:exe",
  "/out:$TmpExe",
  "/r:System.dll",
  "/r:System.Core.dll",
  "/r:System.Drawing.dll",
  "/r:System.Windows.Forms.dll",
  "/r:System.Web.Extensions.dll",
  "/r:$WpfDir\UIAutomationClient.dll",
  "/r:$WpfDir\UIAutomationTypes.dll",
  "/r:$WpfDir\WindowsBase.dll",
  $Src
)

Write-Host "Building river-win-core.exe ($env:PROCESSOR_ARCHITECTURE) with $Csc..."
& $Csc @Args
if ($LASTEXITCODE -ne 0) { throw "csc.exe failed with exit code $LASTEXITCODE" }

Move-Item -Path $TmpExe -Destination $OutExe -Force
Write-Host "  -> $OutExe"
Write-Host "RIVER CUA 4.5 native Windows engine built successfully."
