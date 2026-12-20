# Run with PowerShell 7 from a clean release build for the host platform.
[CmdletBinding()]
param([string]$OutputDirectory)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$osName = if ($IsWindows) { 'windows' } elseif ($IsMacOS) { 'macos' } else { 'linux' }
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$binary = if ($IsWindows) { 'inferbench.exe' } else { 'inferbench' }
$exe = Join-Path $root "target/release/$binary"
$version = (& $exe --version) -replace '^inferbench(\.exe)? ', ''
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Could not read release version' }
if ($env:GITHUB_REF_TYPE -eq 'tag' -and $env:GITHUB_REF_NAME -ne "v$version") { throw 'Tag and binary versions differ' }
$name = "inferbench-$version-$osName-$arch"
$dist = if ($OutputDirectory) { $OutputDirectory } else { Join-Path $root 'target/packages' }
$stage = Join-Path $dist "staging-$([Guid]::NewGuid().ToString('N'))/$name"
New-Item -ItemType Directory -Force -Path "$stage/skills/inferbench" | Out-Null
Copy-Item -LiteralPath $exe -Destination $stage
Copy-Item -LiteralPath "$root/README.md","$root/AGENTS.md","$root/CLAUDE.md" -Destination $stage
Copy-Item -LiteralPath "$root/skills/inferbench/SKILL.md" -Destination "$stage/skills/inferbench"
(Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant() | Set-Content -LiteralPath "$stage/binary.sha256" -Encoding ascii
if ($IsWindows) {
    Copy-Item -LiteralPath "$PSScriptRoot/install.ps1","$root/Start-InferBench.cmd" -Destination $stage
    $archive = "$dist/$name.zip"
    Compress-Archive -LiteralPath $stage -DestinationPath $archive -Force
} else {
    Copy-Item -LiteralPath "$PSScriptRoot/install.sh" -Destination $stage
    $archive = "$dist/$name.tar.gz"
    tar -czf $archive -C (Split-Path -Parent $stage) $name
    if ($LASTEXITCODE -ne 0) { throw 'Could not package InferBench' }
}
$hash = (Get-FileHash -LiteralPath $archive).Hash.ToLowerInvariant()
"$hash  $(Split-Path -Leaf $archive)" | Set-Content -LiteralPath "$archive.sha256" -Encoding ascii
Write-Output $archive
