@echo off
rem reasonix-patched (Windows): start Reasonix as a roster agent. Called by agent-loader, which sets
rem AGENT_NAME and AGENT_IDENTITY_FILE. Fails closed: the harness is not started unless the identity
rem file is readable and not empty. The identity is passed as the system-prompt appendix file that
rem Reasonix reads from REASONIX_APPENDIX_FILE, and the remaining arguments pass through untouched.
rem Set REASONIXIA_BIN to use another reasonix binary (no quote or percent sign); otherwise `reasonix` is taken from PATH.
setlocal enabledelayedexpansion
rem Delayed expansion reads a value without parsing it, so a quote or & in it cannot run anything while it is checked.
if not defined AGENT_NAME goto :noname
set AGENT_NAME | findstr /r /c:"^AGENT_NAME=." >nul
if errorlevel 1 goto :noname
rem The name must be a safe roster name. set | findstr reads it through a pipe, so nothing in the value is parsed as a command.
set AGENT_NAME | findstr /r /c:"^AGENT_NAME=[A-Za-z0-9][A-Za-z0-9_-]*$" >nul
if errorlevel 1 goto :badname
if not defined AGENT_IDENTITY_FILE goto :noidentity
rem The identity file must be the loader cache file for this agent: <dir>\.agent-runtime\<AGENT_NAME>\CORE_IDENTITY.md.
rem AGENT_NAME was validated above, so it is safe inside the pattern.
rem Reject cmd metacharacters first: the suffix pattern alone accepts any prefix, and the value is expanded below.
rem No double quote appears inside a findstr pattern here, because cmd has no backslash escape and a quote would end the argument.
set AGENT_IDENTITY_FILE | findstr /r /c:"^AGENT_IDENTITY_FILE=.*[&|<>]" >nul
if not errorlevel 1 goto :badidentity
set "ID_NOQUOTE=!AGENT_IDENTITY_FILE:"=!"
if not "!ID_NOQUOTE!"=="!AGENT_IDENTITY_FILE!" goto :badidentity
set AGENT_IDENTITY_FILE | findstr /i /r /c:"^AGENT_IDENTITY_FILE=.*\\\.agent-runtime\\%AGENT_NAME%\\CORE_IDENTITY\.md$" >nul
if errorlevel 1 goto :badidentity
setlocal disabledelayedexpansion
if not exist "%AGENT_IDENTITY_FILE%" goto :missing
type "%AGENT_IDENTITY_FILE%" >nul 2>&1
if errorlevel 1 goto :unreadable
for %%I in ("%AGENT_IDENTITY_FILE%") do if %%~zI==0 goto :empty
set "REASONIX_APPENDIX_FILE=%AGENT_IDENTITY_FILE%"
if not defined REASONIXIA_BIN set "REASONIXIA_BIN=reasonix"
rem The binary is invoked quoted, so only a quote or a percent sign can break out of it (%% is expanded before quote handling).
setlocal enabledelayedexpansion
set REASONIXIA_BIN | findstr /r /c:"^REASONIXIA_BIN=.*[%%]" >nul
if not errorlevel 1 goto :badbin
set "BIN_NOQUOTE=!REASONIXIA_BIN:"=!"
if not "!BIN_NOQUOTE!"=="!REASONIXIA_BIN!" goto :badbin
endlocal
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

:badidentity
echo reasonix-patched: AGENT_IDENTITY_FILE is not the identity file of this agent 1>&2
exit /b 1

:badbin
echo reasonix-patched: REASONIXIA_BIN must not contain a double quote or a percent sign 1>&2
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
