@echo off
rem Starts the scan viewer at http://localhost:8080 and opens it in the browser.
rem On the first run the browser opens the page for creating the admin account.
set PATH=C:\Users\14384\anaconda3;C:\Users\14384\anaconda3\Library\bin;%PATH%
cd /d "%~dp0"
C:\Users\14384\anaconda3\python.exe server.py
pause
