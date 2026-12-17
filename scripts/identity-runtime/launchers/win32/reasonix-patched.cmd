@echo off
rem reasonix-patched (Windows): start Reasonix as a roster agent. Called by agent-loader, which sets
rem AGENT_NAME and AGENT_IDENTITY_FILE. Fails closed: the harness is not started unless the identity
rem file is readable and not empty. The identity is passed as the system-prompt appendix file that
rem Reasonix reads from REASONIX_APPENDIX_FILE, and the remaining arguments pass through untouched.
rem Set REASONIXIA_BIN to use another reasonix binary; otherwise `reasonix` is taken from PATH.
setlocal
if not defined AGENT_NAME goto :noname
set AGENT_NAME | findstr /r /c:"^AGENT_NAME=." >nul
if errorlevel 1 goto :noname
rem The name must be a safe roster name. set | findstr reads it through a pipe, so nothing in the value is parsed as a command.
set AGENT_NAME | findstr /r /c:"^AGENT_NAME=[A-Za-z0-9][A-Za-z0-9_-]*$" >nul
if errorlevel 1 goto :badname
if "%AGENT_IDENTITY_FILE%"=="" goto :noidentity
if not exist "%AGENT_IDENTITY_FILE%" goto :missing
type "%AGENT_IDENTITY_FILE%" >nul 2>&1
if errorlevel 1 goto :unreadable
for %%I in ("%AGENT_IDENTITY_FILE%") do if %%~zI==0 goto :empty
set "REASONIX_APPENDIX_FILE=%AGENT_IDENTITY_FILE%"
if "%REASONIXIA_BIN%"=="" set "REASONIXIA_BIN=reasonix"
"%REASONIXIA_BIN%" %*
exit /b %ERRORLEVEL%

:noname
echo reasonix-patched: AGENT_NAME is not set, start through agent-loader 1>&2
exit /b 1

:badname
echo reasonix-patched: AGENT_NAME is not a safe agent name 1>&2
exit /b 1

:noidentity
echo reasonix-patched: AGENT_IDENTITY_FILE is not set 1>&2
exit /b 1

:missing
echo reasonix-patched: identity file is missing: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1

:unreadable
echo reasonix-patched: unreadable identity: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1

:empty
echo reasonix-patched: identity file is empty: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1
