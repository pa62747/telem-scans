@echo off
rem Usage: new_project.bat "path\to\export.zip or .e57" project-name
if "%~2"=="" (
  echo Usage: new_project.bat "export.zip" project-name
  exit /b 1
)
set PATH=C:\Users\14384\anaconda3;C:\Users\14384\anaconda3\Library\bin;%PATH%
set PYTHONWARNINGS=ignore
C:\Users\14384\anaconda3\python.exe "%~dp0tools\build_project.py" "%~1" "%~2"
