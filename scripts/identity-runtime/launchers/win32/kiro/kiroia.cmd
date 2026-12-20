@echo off
rem kiroia (Windows): start Kiro CLI as a roster agent. Called by agent-loader, which sets
rem AGENT_NAME and AGENT_IDENTITY_FILE. Delegates to kiroia.ts (bun is already required by the
rem loader), which validates the identity, writes the Kiro agent file and starts Kiro.
bun "%~dp0..\..\..\kiroia.ts" %*
exit /b %ERRORLEVEL%
