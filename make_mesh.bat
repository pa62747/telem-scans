@echo off
rem Build the 3D surface model ("model" button in the viewer) for a project:  make_mesh.bat project-name
rem Uses a separate Python environment with Open3D (created once with setup_mesh.bat).
if "%~1"=="" (
  echo Usage: make_mesh.bat project-name
  exit /b 1
)
set ENV=%USERPROFILE%\envs\navvis-mesh
set PATH=C:\Users\14384\anaconda3;C:\Users\14384\anaconda3\Library\bin;%PATH%
if not exist "%ENV%\Scripts\python.exe" (
  echo The mesh environment is missing. Run setup_mesh.bat once first.
  exit /b 1
)
"%ENV%\Scripts\python.exe" "%~dp0tools\make_mesh.py" "%~dp0projects\%~1"
if errorlevel 1 goto :end
rem colour from the panoramas; fewer triangles, the photo carries the detail
"%ENV%\Scripts\python.exe" "%~dp0tools\texture_mesh.py" "%~dp0projects\%~1" --triangles 700000
:end
pause
