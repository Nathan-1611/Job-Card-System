@echo off
setlocal enabledelayedexpansion
cd /d "%~dp0"
title Job tracker: install the helper programs
echo.
echo  Installs everything the job tracker's helper tools need:
echo    Python 3.12 + packages (3D PDF pipeline, CAM quote planner, part assistant), ffmpeg (video shrinking), Node.js (the server).
echo  Needs internet, and takes 5 to 15 minutes the first time. Safe to run again: anything already installed is skipped.
echo.
pause

where winget >nul 2>nul
if errorlevel 1 (
  echo  Windows "winget" was not found. Install "App Installer" from the Microsoft Store, or install Python 3.12, Node.js and ffmpeg by hand, then run this again.
  pause & exit /b 1
)

rem ---- Node.js ----
where node >nul 2>nul
if errorlevel 1 (
  echo [1/4] Installing Node.js LTS...
  winget install -e --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
) else (echo [1/4] Node.js is already installed.)

rem ---- Python 3.12 (the packages need 3.10 to 3.12) ----
set PYX=
py -3.12 --version >nul 2>nul && set PYX=py -3.12
if "%PYX%"=="" py -3.11 --version >nul 2>nul && set PYX=py -3.11
if "%PYX%"=="" py -3.10 --version >nul 2>nul && set PYX=py -3.10
if "%PYX%"=="" python -c "import sys; sys.exit(0 if (3,10)<=sys.version_info[:2]<=(3,12) else 1)" >nul 2>nul && set PYX=python
if "%PYX%"=="" (
  echo [2/4] Installing Python 3.12...
  winget install -e --id Python.Python.3.12 --accept-package-agreements --accept-source-agreements
  set PYX=py -3.12
) else (echo [2/4] Found Python: %PYX%)

rem ---- ffmpeg (optional, shrinks uploaded videos) ----
where ffmpeg >nul 2>nul
if errorlevel 1 (
  echo [3/4] Installing ffmpeg...
  winget install -e --id Gyan.FFmpeg --accept-package-agreements --accept-source-agreements
) else (echo [3/4] ffmpeg is already installed.)

rem ---- Python packages: kept OUTSIDE the job tracker folder, so updating (replacing) the job tracker never removes them ----
set HELPERS=%ProgramData%\JobTrackerHelpers
set VENV=%HELPERS%\venv
rem an older install that put the packages in step3d\venv is reused as it is (nothing to reinstall)
if not exist "%VENV%\Scripts\python.exe" if exist "%~dp0step3d\venv\Scripts\python.exe" set VENV=%~dp0step3d\venv
echo [4/4] Python packages in %VENV%
if not exist "%VENV%\Scripts\python.exe" (
  if not exist "%HELPERS%" mkdir "%HELPERS%"
  %PYX% -m venv "%VENV%"
  if errorlevel 1 (echo Could not create the Python environment. Close this window, open a NEW one and run this again: a fresh Python install is only seen by new windows. & pause & exit /b 1)
)
rem install ONLY what is missing (a complete set takes a second to check and nothing is downloaded)
set MISSING=
for /f "usebackq delims=" %%m in (`"%VENV%\Scripts\python.exe" "%~dp0step3d\check_helpers.py" --missing`) do set MISSING=%%m
if "%MISSING%"=="" (
  echo  All Python packages are already installed: nothing to download.
) else (
  echo  Missing: %MISSING%   ^(cadquery-ocp is large: be patient^)
  "%VENV%\Scripts\python.exe" -m pip install %MISSING%
  if errorlevel 1 (echo. & echo A package failed to install: see the message above, then run this again. It only retries what is still missing. & pause & exit /b 1)
)

echo.
echo  Checking everything...
"%VENV%\Scripts\python.exe" "%~dp0step3d\check_helpers.py"
echo.
echo  The server finds this Python by itself: nothing else to set. It stays installed when you replace the job tracker folder with a newer version.
echo  Done. Restart the server so it picks the tools up; its start-up lines should say "Model planning" and "3D PDF tool : READY".
pause
