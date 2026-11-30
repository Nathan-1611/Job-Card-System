@echo off
rem Moves all test data (floor log, part history, uploads, backups) into _old-data so the next test starts empty. Stop the server first.
cd /d "%~dp0"
node tools\clean-test-data.js
pause
