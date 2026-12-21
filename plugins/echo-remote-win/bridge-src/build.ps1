# Build the Windows x64 bridge into ..\bin\echo-remote-bridge-x64.exe with MSVC.
#
# Needs Visual Studio 2022 Build Tools (or any Visual Studio 2022) with the
# "Desktop development with C++" workload and a Windows SDK. Nothing else: the
# bridge only uses Winsock and the IP Helper API, and the CRT is linked
# statically, so the exe runs on any Windows 10/11 x64 machine.
#
# Usage: .\bridge-src\build.ps1
#
# The unit tests (bridge_tests.cpp) are compiled and run first; the shipped
# executable is only produced when they pass.
#
# Keep this file ASCII-only. Windows PowerShell 5.1 reads BOM-less scripts in the
# system ANSI code page, and a mis-decoded comment can swallow the newline after
# it, silently turning the next statement into part of the comment.

$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# --- locate the x64 C++ toolset and import its environment --------------------
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio\Installer\vswhere.exe'
if (-not (Test-Path $vswhere)) {
    throw 'vswhere.exe not found. Install Visual Studio 2022 Build Tools with the "Desktop development with C++" workload.'
}
$installation = & $vswhere -latest -products * -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath |
    Select-Object -First 1
if (-not $installation) {
    throw 'No Visual Studio 2022 installation with the x64 C++ toolset found.'
}
$vcvars = Join-Path $installation 'VC\Auxiliary\Build\vcvars64.bat'
$environment = & cmd.exe /c "`"$vcvars`" >nul 2>&1 && set"
if ($LASTEXITCODE -ne 0) {
    throw "vcvars64.bat failed: $vcvars"
}
foreach ($line in $environment) {
    if ($line -match '^([^=]+)=(.*)$') {
        Set-Item -Path "env:$($matches[1])" -Value $matches[2]
    }
}
if (-not (Get-Command cl.exe -ErrorAction SilentlyContinue)) {
    throw 'cl.exe is not on PATH after importing the MSVC environment.'
}

# --- compiler options ---------------------------------------------------------
# /MT                 static CRT: no Visual C++ runtime DLL needed on the target machine
# /O1 /GL /Gw /Gy     optimise for size (whole-program optimisation, see /LTCG below)
# /W4 /WX             warnings are errors
# /Brepro             deterministic output: the same sources rebuild byte for byte
$compile = @(
    '/nologo', '/c', '/std:c++17', '/EHsc', '/GR-', '/W4', '/WX',
    '/O1', '/GL', '/Gw', '/Gy', '/Zc:inline', '/MT', '/Brepro', '/utf-8',
    '/DWIN32_LEAN_AND_MEAN', '/DNOMINMAX', '/D_WIN32_WINNT=0x0A00'
)
# cl needs /MT again when linking so that it picks the static CRT import library.
$common = @('/nologo', '/MT', '/Brepro')
$link = @('/LTCG', '/OPT:REF', '/OPT:ICF', '/INCREMENTAL:NO', '/BREPRO', '/WX')

$pluginRoot = Split-Path $PSScriptRoot -Parent
$exe = Join-Path $pluginRoot 'bin\echo-remote-bridge-x64.exe'
$sources = @('bridge.cpp', 'main.cpp', 'bridge_tests.cpp') | ForEach-Object { Join-Path $PSScriptRoot $_ }

# Object files and the test executable go to a scratch directory outside the repo.
$work = Join-Path ([IO.Path]::GetTempPath()) ('echo-remote-win-bridge-' + [Guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $work | Out-Null
Push-Location $work
try {
    & cl.exe $compile $sources
    if ($LASTEXITCODE -ne 0) { throw 'compilation failed.' }

    $testExe = Join-Path $work 'bridge-tests.exe'
    & cl.exe $common "/Fe$testExe" bridge.obj bridge_tests.obj /link $link
    if ($LASTEXITCODE -ne 0) { throw 'linking the unit tests failed.' }
    & $testExe
    if ($LASTEXITCODE -ne 0) { throw 'bridge unit tests failed.' }

    New-Item -ItemType Directory -Force -Path (Split-Path $exe) | Out-Null
    & cl.exe $common "/Fe$exe" bridge.obj main.obj /link $link
    if ($LASTEXITCODE -ne 0) { throw 'linking the bridge failed.' }
}
finally {
    Pop-Location
    Remove-Item -Recurse -Force $work -ErrorAction SilentlyContinue
}

Write-Host ''
Get-Item $exe | Format-List Name, Length
