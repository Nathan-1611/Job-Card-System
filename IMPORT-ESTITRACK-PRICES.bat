@echo off
cd /d "%~dp0"
set /p D=Type or paste the path of the Estitrack DATA folder (a COPY, not the live one): 
node tools\estitrack-import.js prices "%D%" --out pricebook.jsonl
echo.
echo Done. pricebook.jsonl is only ever added to. Open /quote from a Monitor station.
pause
