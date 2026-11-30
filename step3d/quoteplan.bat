@echo off
rem Drag a STEP file onto this to plan it for quoting.
if "%~1"=="" (echo Drag a STEP file onto quoteplan.bat & pause & exit /b)
set /p MAT=Material (e.g. 6061, 7075, 316, 17-4, EN8, 4140, Ti-6Al-4V, PEEK, acetal): 
set /p QTY=Quantity: 
python "%~dp0quoteplan.py" "%~1" --material "%MAT%" --qty %QTY%
if exist "%~dpn1_plan.html" start "" "%~dpn1_plan.html"
pause
