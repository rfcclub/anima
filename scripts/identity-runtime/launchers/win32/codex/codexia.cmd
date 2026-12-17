@echo off
rem codexia (Windows): start Codex as a roster agent. Called by agent-loader, which passes the
rem identity projection file as the first argument and sets AGENT_NAME and AGENT_IDENTITY_FILE.
rem Delegates to codexia.ps1 so identity validation and the TOML-safe developer context run with
rem PowerShell. Set CODEXIA_BIN to use another codex binary.
setlocal
powershell.exe -NoProfile -ExecutionPolicy Bypass -File "%~dp0codexia.ps1" %*
exit /b %ERRORLEVEL%
