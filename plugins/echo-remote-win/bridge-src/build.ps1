# Build the Windows x64 bridge into ..\bin\echo-remote-bridge-x64.exe.
# The bridge only needs the Go standard library: one Go toolchain, no CGO.
# Usage: .\bridge-src\build.ps1
#
# Keep this file ASCII-only. Windows PowerShell 5.1 reads BOM-less scripts in the
# system ANSI code page, and a mis-decoded comment can swallow the newline after
# it, silently turning the next statement into part of the comment.
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

# Offline and reproducible: no toolchain downloads; no local paths or VCS state
# in the binary, so the same version rebuilds byte for byte.
$env:CGO_ENABLED = '0'
$env:GOTOOLCHAIN = 'local'
$env:GOPROXY = 'off'
$env:GOOS = 'windows'
$env:GOARCH = 'amd64'

$unformatted = gofmt -l .
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
if ($unformatted) {
    Write-Error "gofmt needed: $unformatted"
    exit 1
}
go vet ./...
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
go test ./...
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }

# -buildvcs=false: keep repository state out of the binary.
go build -trimpath -buildvcs=false -ldflags '-s -w' -o ..\bin\echo-remote-bridge-x64.exe .
if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
Remove-Item Env:GOOS, Env:GOARCH

Get-Item ..\bin\echo-remote-bridge-x64.exe | Format-List Name, Length
