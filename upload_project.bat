@echo off
rem Upload a project to the hosted viewer:  upload_project.bat project-name [srv-xxx@ssh.frankfurt.render.com]
rem The SSH address is needed only the first time; it is remembered afterwards.
if "%~1"=="" (
  echo Usage: upload_project.bat project-name [ssh-address]
  exit /b 1
)
set PATH=C:\Users\14384\anaconda3;C:\Users\14384\anaconda3\Library\bin;%PATH%
C:\Users\14384\anaconda3\python.exe "%~dp0tools\upload_project.py" %*
pause
