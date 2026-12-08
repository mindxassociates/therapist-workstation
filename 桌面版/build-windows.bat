@echo off
setlocal
cd /d %~dp0
echo === Therapist Workstation - Windows build ===
where go >nul 2>nul
if errorlevel 1 (
  echo [ERROR] Go is not installed yet. Install it once from https://go.dev/dl/ and run this file again.
  pause
  exit /b 1
)
where wails >nul 2>nul
if errorlevel 1 (
  echo Installing the Wails build tool ^(first run only^)...
  go install github.com/wailsapp/wails/v2/cmd/wails@v2.17.2
  set "PATH=%PATH%;%USERPROFILE%\go\bin"
)
where node >nul 2>nul
if not errorlevel 1 node scripts\check-version.cjs
wails build
if errorlevel 1 (
  echo.
  echo BUILD FAILED - see the messages above.
  pause
  exit /b 1
)
if not exist release mkdir release
copy /y "build\bin\therapist-workstation.exe" "release\therapist-workstation.exe" >nul
echo.
echo Done: release\therapist-workstation.exe
pause
