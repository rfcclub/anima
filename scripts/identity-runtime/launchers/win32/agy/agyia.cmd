@echo off
rem agyia (Windows): start Antigravity CLI (agy) as a roster agent. Called by agent-loader, which
rem sets AGENT_NAME and AGENT_IDENTITY_FILE. Delegates to agyia.ps1 so identity validation,
rem agent.md projection, and clean environment isolation run with PowerShell.
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0agyia.ps1" %*
exit /b %ERRORLEVEL%
