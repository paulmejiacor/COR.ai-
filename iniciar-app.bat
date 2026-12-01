@echo off
cd /d "%~dp0apps\mobile"
echo.
echo Carpeta actual: %cd%
echo.
call npx expo start -c
pause
