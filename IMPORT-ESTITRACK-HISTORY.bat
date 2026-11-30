@echo off
cd /d "%~dp0"
set /p D=Type or paste the path of the Estitrack DATA folder (a COPY, not the live one): 
set /p F=Start fresh and replace the earlier import? (type Y to REDO the whole import, Enter to only add new orders): 
if /i "%F%"=="Y" (node tools\estitrack-import.js history "%D%" --out master.jsonl --fresh) else (node tools\estitrack-import.js history "%D%" --out master.jsonl)
echo.
echo Done. The earlier file is kept next to it as master.before-fresh-....jsonl. Restart the server: open Estitrack orders stay open (Management > "Put the open orders on the floor"), closed ones are in Part history.
pause
