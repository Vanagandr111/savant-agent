@echo off
timeout /t 70 /nobreak >nul
"C:\Users\home\AppData\Local\Python\pythoncore-3.14-64\python.exe" "D:\projects\toolchain\shoot.py" savant "C:\shared\modelx-1.png" > "D:\projects\hermes-agent\.lab-shot.log" 2>&1
if errorlevel 1 "C:\Users\home\AppData\Local\Python\pythoncore-3.14-64\python.exe" "D:\projects\toolchain\shoot.py" electron "C:\shared\modelx-1.png" > "D:\projects\hermes-agent\.lab-shot.log" 2>&1
