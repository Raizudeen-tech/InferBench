@echo off
setlocal
rem Use Windows PowerShell's built-in modules even when called from PowerShell 7.
set "PSModulePath=%SystemRoot%\System32\WindowsPowerShell\v1.0\Modules"
pushd "%~dp0" || exit /b 1
set "INFERBENCH_EXE=%CD%\inferbench.exe"
if exist "%INFERBENCH_EXE%" goto launch
if exist "portable\inferbench-windows-x64.zip" goto portable
set "INFERBENCH_EXE=%CD%\target\release\inferbench.exe"
if exist "%INFERBENCH_EXE%" goto launch

rem A source checkout includes the portable Windows package. Check both the
rem archive and the cached executable so an updated ZIP takes effect on launch.
:portable
set "INFERBENCH_EXE=%CD%\target\portable\inferbench.exe"
powershell.exe -NoProfile -NonInteractive -Command ^
  "$ErrorActionPreference = 'Stop';" ^
  "$archive = 'portable\inferbench-windows-x64.zip';" ^
  "$expected = ((Get-Content -LiteralPath ($archive + '.sha256') -Raw).Trim() -split '\s+')[0];" ^
  "$sha = [Security.Cryptography.SHA256]::Create();" ^
  "function Read-Digest($stream) { try { [BitConverter]::ToString($sha.ComputeHash($stream)).Replace('-','') } finally { $stream.Dispose() } };" ^
  "$path = (Resolve-Path -LiteralPath $archive).Path;" ^
  "if ((Read-Digest ([IO.File]::OpenRead($path))) -ne $expected) { throw 'InferBench ZIP checksum mismatch' };" ^
  "Add-Type -AssemblyName System.IO.Compression.FileSystem;" ^
  "$zip = [IO.Compression.ZipFile]::OpenRead($path);" ^
  "try {" ^
  "  $entry = $zip.Entries | Where-Object Name -eq 'inferbench.exe';" ^
  "  $hash = Read-Digest ($entry.Open());" ^
  "  $exe = $env:INFERBENCH_EXE;" ^
  "  if (!(Test-Path -LiteralPath $exe) -or (Read-Digest ([IO.File]::OpenRead($exe))) -ne $hash) {" ^
  "    [void][IO.Directory]::CreateDirectory((Split-Path -Parent $exe));" ^
  "    [IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $exe, $true)" ^
  "  }" ^
  "} finally { $zip.Dispose() }"
if errorlevel 1 (
  echo Could not load the Windows package. See "Start the dashboard" in README.md.
  if /i not "%~1"=="--check" pause
  popd
  exit /b 1
)

:launch
if exist "binary.sha256" (
  powershell.exe -NoProfile -NonInteractive -Command "$ErrorActionPreference = 'Stop'; $sha = [Security.Cryptography.SHA256]::Create(); $hash = [BitConverter]::ToString($sha.ComputeHash([IO.File]::ReadAllBytes($env:INFERBENCH_EXE))).Replace('-',''); if ($hash -ne (Get-Content -Raw -LiteralPath 'binary.sha256').Trim()) { throw 'InferBench executable checksum mismatch' }"
  if errorlevel 1 goto failed
)
if /i "%~1"=="--check" (
  "%INFERBENCH_EXE%" doctor
  goto done
)
echo Keep this window open while using InferBench.
rem Let Studio bind a free port before opening its printed loopback URL.
powershell.exe -NoProfile -NonInteractive -Command "& $env:INFERBENCH_EXE serve --port 0 | ForEach-Object { Write-Host $_; if ($_ -match '^InferBench dashboard (http://127\.0\.0\.1:[0-9]+/)$') { try { Start-Process -FilePath $Matches[1] -ErrorAction Stop } catch { Write-Host 'Open the address above in a browser.' } } }; exit $LASTEXITCODE"
if not errorlevel 1 goto done
:failed
echo Studio could not start. Check the error above.
if /i not "%~1"=="--check" pause
popd
exit /b 1
:done
set "result=%errorlevel%"
popd
exit /b %result%
