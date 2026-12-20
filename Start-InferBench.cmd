@echo off
setlocal
cd /d "%~dp0"
set "INFERBENCH_EXE=%~dp0target\release\inferbench.exe"
if not exist "%INFERBENCH_EXE%" set "INFERBENCH_EXE=%~dp0inferbench.exe"
if not exist "%INFERBENCH_EXE%" (
  echo Build InferBench first. See README.md for instructions.
  pause
  exit /b 1
)
echo Keep this window open while using InferBench.
rem Let Studio bind a free port before opening its printed loopback URL.
powershell.exe -NoProfile -NonInteractive -Command "& $env:INFERBENCH_EXE serve --port 0 | ForEach-Object { Write-Host $_; if ($_ -match '^InferBench dashboard (http://127\.0\.0\.1:[0-9]+/)$') { Start-Process -FilePath $Matches[1] } }; exit $LASTEXITCODE"
if errorlevel 1 (
  echo Studio could not start. Check the error above.
  pause
)
