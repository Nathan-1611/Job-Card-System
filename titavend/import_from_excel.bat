@echo off
cd /d "%~dp0"
if "%~1"=="" (
  echo Drag your TitaVend .xlsm file onto this file to import it.
  pause
  exit /b
)
where py >/dev/null 2>/dev/null && (py -3 migrate_from_excel.py "%~1") || (python migrate_from_excel.py "%~1")
pause
