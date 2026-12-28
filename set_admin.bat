@echo off
rem Create an admin account or change its password: set_admin.bat <username>
if "%~1"=="" (
  echo Usage: set_admin.bat username
  exit /b 1
)
set PATH=C:\Users\14384\anaconda3;C:\Users\14384\anaconda3\Library\bin;%PATH%
cd /d "%~dp0"
C:\Users\14384\anaconda3\python.exe manage.py admin %1
pause
