@echo off
bun "%~dp0agent-loader.ts" launch %*
exit /b %ERRORLEVEL%
