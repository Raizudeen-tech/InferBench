# PowerShell 7 or Windows PowerShell 5.1, after a clean release build.
[CmdletBinding()]
param([string]$OutputDirectory, [switch]$RepositoryWindows)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $PSScriptRoot
$windows = $IsWindows -or $PSVersionTable.PSEdition -eq 'Desktop'
$osName = if ($windows) { 'windows' } elseif ($IsMacOS) { 'macos' } else { 'linux' }
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
$binary = if ($windows) { 'inferbench.exe' } else { 'inferbench' }
$exe = Join-Path $root "target/release/$binary"
if ($RepositoryWindows) {
    if (!$windows -or $arch -ne 'x64') { throw 'Build the repository package on Windows x64' }
    $exe = Join-Path $root 'target/x86_64-pc-windows-msvc/release/inferbench.exe'
    if (!$OutputDirectory) { $OutputDirectory = Join-Path $root 'portable' }
}
$version = (& $exe --version) -replace '^inferbench(\.exe)? ', ''
if ($LASTEXITCODE -ne 0 -or $version -notmatch '^\d+\.\d+\.\d+$') { throw 'Could not read release version' }
if ($env:GITHUB_REF_TYPE -eq 'tag' -and $env:GITHUB_REF_NAME -ne "v$version") { throw 'Tag and binary versions differ' }
$name = "inferbench-$version-$osName-$arch"
$dist = if ($OutputDirectory) { $OutputDirectory } else { Join-Path $root 'target/packages' }
New-Item -ItemType Directory -Force -Path $dist | Out-Null
$stage = Join-Path $root "target/packages/staging-$([Guid]::NewGuid().ToString('N'))/$name"
New-Item -ItemType Directory -Force -Path "$stage/skills/inferbench" | Out-Null
New-Item -ItemType Directory -Force -Path "$stage/docs" | Out-Null
Get-ChildItem -LiteralPath "$root/docs" -Filter '*.md' -File |
    Where-Object { $_.Name -notin 'gateway-plan.md', 'studio-gateway-setup.md' } | Copy-Item -Destination "$stage/docs"
New-Item -ItemType Directory -Force -Path "$stage/examples" | Out-Null
Copy-Item -LiteralPath "$root/examples/chat.toml" -Destination "$stage/examples"
Copy-Item -LiteralPath $exe -Destination $stage
Copy-Item -LiteralPath "$root/README.md","$root/AGENTS.md","$root/CLAUDE.md" -Destination $stage
Copy-Item -LiteralPath "$root/skills/inferbench/SKILL.md" -Destination "$stage/skills/inferbench"
(Get-FileHash -LiteralPath $exe).Hash.ToLowerInvariant() | Set-Content -LiteralPath "$stage/binary.sha256" -Encoding ascii
if ($windows) {
    Copy-Item -LiteralPath "$PSScriptRoot/install.ps1","$root/Start-InferBench.cmd" -Destination $stage
    $archive = if ($RepositoryWindows) { "$dist/inferbench-windows-x64.zip" } else { "$dist/$name.zip" }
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
