@echo off
setlocal
set "SCRIPT=%~dp0train_map.py"

rem Prefer the Python launcher (pyw), then a real pythonw on PATH.
where pyw >nul 2>&1 && (start "" pyw "%SCRIPT%" & exit /b)

for /f "delims=" %%P in ('where pythonw 2^>nul') do (
    echo %%P | find /i "WindowsApps" >nul || (start "" "%%P" "%SCRIPT%" & exit /b)
)

rem Common install locations not on PATH.
for /d %%D in ("%LocalAppData%\Programs\Python\Python3*" "%ProgramFiles%\Python3*") do (
    if exist "%%~D\pythonw.exe" (start "" "%%~D\pythonw.exe" "%SCRIPT%" & exit /b)
)

echo Python was not found on this computer.
echo Install it with:  winget install Python.Python.3.14
echo (or from https://www.python.org/downloads/ - tick "Add python.exe to PATH")
pause
