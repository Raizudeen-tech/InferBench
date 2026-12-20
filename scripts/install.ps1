[CmdletBinding()]
param([string]$BinDir = (Join-Path $HOME '.inferbench\bin'))
$ErrorActionPreference = 'Stop'
$source = Join-Path $PSScriptRoot 'inferbench.exe'
$expected = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'binary.sha256') -Raw).Trim()
if ((Get-FileHash -LiteralPath $source -Algorithm SHA256).Hash -ne $expected) {
    throw 'InferBench checksum mismatch'
}
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null
$destination = Join-Path $BinDir 'inferbench.exe'
Copy-Item -LiteralPath $source -Destination $destination -Force
& $destination doctor
if ($LASTEXITCODE -ne 0) { throw 'InferBench installation self-test failed' }
Write-Output "Installed $destination"
Write-Output "Use the absolute path or add $BinDir to your user PATH."
Write-Output "codex mcp add inferbench -- `"$destination`" mcp"
Write-Output "claude mcp add --scope user --transport stdio inferbench -- `"$destination`" mcp"
