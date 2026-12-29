@echo off
rem One-time setup of the Python environment used by make_mesh.bat (Open3D is large: ~1 GB).
set ENV=%USERPROFILE%\envs\navvis-mesh
C:\Users\14384\anaconda3\python.exe -m venv "%ENV%"
"%ENV%\Scripts\python.exe" -m pip install --upgrade pip
"%ENV%\Scripts\python.exe" -m pip install -r "%~dp0tools\requirements-mesh.txt"
pause
