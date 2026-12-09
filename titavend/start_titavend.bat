@echo off
title TiTaVEND server
cd /d "%~dp0"
where py >nul 2>nul && (py -3 "%~dp0server.py") || (python "%~dp0server.py")
echo.
echo TiTaVEND has stopped.
pause
