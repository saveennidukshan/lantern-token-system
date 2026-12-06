@echo off
cd /d "%~dp0"
echo Checking project dependencies...
call npm install
if errorlevel 1 goto :error
echo Starting Lantern Desk...
call npm start
if errorlevel 1 goto :error
goto :eof
:error
echo.
echo The app could not start. Check the error above.
pause
