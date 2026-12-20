@echo off
rem reasonix-patched (Windows): start Reasonix as a roster agent. Called by agent-loader, which sets
rem AGENT_NAME and AGENT_IDENTITY_FILE. Fails closed: the harness is not started unless the identity
rem file is readable and not empty. The identity is passed as the system-prompt appendix file that
rem Reasonix reads from REASONIX_APPENDIX_FILE, and the remaining arguments pass through untouched.
rem Set REASONIXIA_BIN to use another reasonix binary (no quote or percent sign); otherwise `reasonix` is taken from PATH.
setlocal disabledelayedexpansion
call :check
if errorlevel 1 exit /b 1
if not exist "%AGENT_IDENTITY_FILE%" goto :missing
type "%AGENT_IDENTITY_FILE%" >nul 2>&1
if errorlevel 1 goto :unreadable
for %%I in ("%AGENT_IDENTITY_FILE%") do if %%~zI==0 goto :empty
set "REASONIX_APPENDIX_FILE=%AGENT_IDENTITY_FILE%"
rem An empty variable cannot exist on Windows, so an empty REASONIXIA_BIN is the same as an unset one and falls back to reasonix.
if not defined REASONIXIA_BIN set "REASONIXIA_BIN=reasonix"
"%REASONIXIA_BIN%" %*
exit /b %ERRORLEVEL%

rem Validation runs in its own balanced setlocal scope. Delayed expansion reads a value without parsing it,
rem so a quote or & in it cannot run anything while it is checked. The main body keeps delayed expansion off.
:check
setlocal enabledelayedexpansion
if not defined AGENT_NAME goto :checknoname
rem The name must be a safe roster name. set | findstr reads it through a pipe, so nothing in the value is parsed as a command.
set AGENT_NAME | findstr /r /c:"^AGENT_NAME=[A-Za-z0-9][A-Za-z0-9_-]*$" >nul
if errorlevel 1 goto :checkbadname
if not defined AGENT_IDENTITY_FILE goto :checknoidentity
rem The identity file must be the loader cache file for this agent: <dir>\.agent-runtime\<AGENT_NAME>\CORE_IDENTITY.md.
rem Reject cmd metacharacters and percent signs first: the suffix pattern alone accepts any prefix.
rem No double quote appears inside a findstr pattern here, because cmd has no backslash escape and a quote would end the argument.
set AGENT_IDENTITY_FILE | findstr /r /c:"^AGENT_IDENTITY_FILE=.*[&|<>%%]" >nul
if not errorlevel 1 goto :checkbadidentity
rem A double quote cannot be written in a findstr pattern or compared inside quotes, so allow only printable ASCII except the quote (space ! and # to ~).
set AGENT_IDENTITY_FILE | findstr /r /c:"^AGENT_IDENTITY_FILE=[ !#-~]*$" >nul
if errorlevel 1 goto :checkbadidentity
set AGENT_IDENTITY_FILE | findstr /i /r /c:"^AGENT_IDENTITY_FILE=.*\\\.agent-runtime\\%AGENT_NAME%\\CORE_IDENTITY\.md$" >nul
if errorlevel 1 goto :checkbadidentity
rem The binary is invoked quoted, so only a quote or a percent sign can break out of it.
if not defined REASONIXIA_BIN goto :checkok
set REASONIXIA_BIN | findstr /r /c:"^REASONIXIA_BIN=.*[%%]" >nul
if not errorlevel 1 goto :checkbadbin
set REASONIXIA_BIN | findstr /r /c:"^REASONIXIA_BIN=[ !#-~]*$" >nul
if errorlevel 1 goto :checkbadbin
:checkok
endlocal
exit /b 0
:checknoname
endlocal
goto :noname
:checkbadname
endlocal
goto :badname
:checknoidentity
endlocal
goto :noidentity
:checkbadidentity
endlocal
goto :badidentity
:checkbadbin
endlocal
goto :badbin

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
