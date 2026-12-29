# Called on a clean Windows runner with the verified, unpacked archive.
param([Parameter(Mandatory)][string]$Stage)
$ErrorActionPreference = 'Stop'
$compiler = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Inno Setup 6\ISCC.exe'
if (!(Test-Path -LiteralPath $compiler)) {
    choco install innosetup --yes --no-progress
    if ($LASTEXITCODE) { throw 'Cannot install Inno Setup' }
}
$dist = (Resolve-Path 'target/packages').Path
$version = (& "$Stage\inferbench.exe" --version) -replace '^inferbench(\.exe)? ', ''
if ($version -notmatch '^\d+\.\d+\.\d+$') { throw 'Invalid version' }
& $compiler /Qp "/DVersion=$version" "/DStage=$Stage" "/DDist=$dist" "$PSScriptRoot\windows.iss"
if ($LASTEXITCODE) { throw 'Cannot compile Windows installer' }
$name = "inferbench-$version-windows-x64-setup.exe"
$installer = Join-Path $dist $name
$dest = Join-Path $env:RUNNER_TEMP 'installed studio'
$flags = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART'
$proc = Start-Process -FilePath $installer -ArgumentList "$flags /DIR=""$dest""" -WindowStyle Hidden -PassThru -Wait
if ($proc.ExitCode) { throw 'Silent installation failed' }
& "$dest\Start-InferBench.cmd" --check
if ($LASTEXITCODE) { throw 'Installed launcher failed' }
$proc = Start-Process -FilePath "$dest\unins000.exe" -ArgumentList $flags -WindowStyle Hidden -PassThru -Wait
if ($proc.ExitCode -or (Test-Path "$dest\inferbench.exe")) { throw 'Uninstall failed' }
$hash = (Get-FileHash -LiteralPath $installer).Hash.ToLowerInvariant()
"$hash  $name" | Set-Content -LiteralPath "$installer.sha256" -Encoding ascii
