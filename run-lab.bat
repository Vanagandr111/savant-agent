@echo off
set "PATH=D:\projects\toolchain\node26;%PATH%"
set "HERMES_HOME=D:\projects\hermes-agent\.lab-home"
cd /d "D:\projects\hermes-agent\apps\desktop"
if exist "D:\projects\hermes-agent\apps\desktop\release\win-unpacked\Savant.exe" (
  "D:\projects\hermes-agent\apps\desktop\release\win-unpacked\Savant.exe" --user-data-dir="D:\projects\hermes-agent\.lab-userdata" --remote-debugging-port=9333 >> "D:\projects\hermes-agent\.lab-electron.log" 2>&1
) else (
  "D:\projects\hermes-agent\apps\desktop\node_modules\electron\dist\electron.exe" . --user-data-dir="D:\projects\hermes-agent\.lab-userdata" --remote-debugging-port=9333 >> "D:\projects\hermes-agent\.lab-electron.log" 2>&1
)
