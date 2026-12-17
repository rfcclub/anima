@echo off
rem claudia (Windows): start Claude Code as a roster agent. Called by agent-loader, which sets
rem AGENT_NAME and AGENT_IDENTITY_FILE. Fails closed: the harness is not started unless the
rem identity file is present and not empty. Set CLAUDIA_BIN to use another claude binary.
setlocal
if "%AGENT_NAME%"=="" goto :noname
if "%AGENT_IDENTITY_FILE%"=="" goto :noidentity
if not exist "%AGENT_IDENTITY_FILE%" goto :unreadable
type "%AGENT_IDENTITY_FILE%" >nul 2>&1
if errorlevel 1 goto :unreadable
for %%I in ("%AGENT_IDENTITY_FILE%") do if %%~zI==0 goto :empty
if "%CLAUDIA_BIN%"=="" set "CLAUDIA_BIN=claude"
"%CLAUDIA_BIN%" --append-system-prompt-file "%AGENT_IDENTITY_FILE%" %*
exit /b %ERRORLEVEL%

:noname
echo claudia: AGENT_NAME is not set, start through agent-loader 1>&2
exit /b 1

:noidentity
echo claudia: AGENT_IDENTITY_FILE is not set 1>&2
exit /b 1

:unreadable
echo claudia: unreadable identity: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1

:empty
echo claudia: identity file is empty: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1
