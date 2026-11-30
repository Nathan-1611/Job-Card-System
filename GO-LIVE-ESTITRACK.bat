@echo off
rem One clean start for going live: test data out of the way, the Estitrack history imported again from a fresh copy of its data.
cd /d "%~dp0"
echo STEP 1 of 2: move all test data (floor log, part history, uploads, backups) into _old-data. Stop the server first.
node tools\clean-test-data.js
echo.
echo STEP 2 of 2: import the Estitrack history again (real due dates, open orders stay open, closed orders go to part history).
call IMPORT-ESTITRACK-HISTORY.bat
