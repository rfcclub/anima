@echo off
rem kiroia (Windows): start Kiro CLI as a roster agent. Called by agent-loader, which sets
rem AGENT_NAME and AGENT_IDENTITY_FILE.
rem
rem Kiro takes a named agent from %USERPROFILE%\.kiro\agents\<name>.json, whose prompt field may
rem be a file:// URI. This launcher writes that agent file from the identity the loader prepared
rem (rewritten on every launch, written atomically through a temp file), then starts kiro-cli with
rem that agent and passes the remaining arguments through.
rem
rem Fails closed: nothing is written and Kiro is not started unless AGENT_NAME is a safe file stem
rem and AGENT_IDENTITY_FILE is readable and non-empty.
rem
rem Kiro keeps its own login and settings: this launcher reads and prints no credential.
rem KIROIA_BIN overrides the kiro-cli binary; KIROIA_AGENTS_DIR overrides the agent directory.
setlocal enabledelayedexpansion
if "%AGENT_NAME%"=="" goto :noname
echo(%AGENT_NAME%| findstr /r /x /c:"[a-z0-9][a-z0-9-]*" >nul || goto :badname
if "%AGENT_IDENTITY_FILE%"=="" goto :noidentity
if not exist "%AGENT_IDENTITY_FILE%" goto :unreadable
for %%I in ("%AGENT_IDENTITY_FILE%") do if %%~zI==0 goto :empty

rem Full path of the identity file: the prompt URI must not depend on the current directory.
for %%I in ("%AGENT_IDENTITY_FILE%") do set "KIRO_IDENTITY=%%~fI"
set "KIRO_URI=!KIRO_IDENTITY:\=/!"
set "KIRO_URI=file:///!KIRO_URI!"

if "%KIROIA_AGENTS_DIR%"=="" (
  if "%USERPROFILE%"=="" goto :nohome
  set "KIROIA_AGENTS_DIR=%USERPROFILE%\.kiro\agents"
)
if not exist "%KIROIA_AGENTS_DIR%" mkdir "%KIROIA_AGENTS_DIR%" 2>nul
if not exist "%KIROIA_AGENTS_DIR%" goto :noagentsdir

set "KIRO_TARGET=%KIROIA_AGENTS_DIR%\%AGENT_NAME%.json"
set "KIRO_TMP=%KIROIA_AGENTS_DIR%\.%AGENT_NAME%.%RANDOM%%RANDOM%.tmp"
> "!KIRO_TMP!" (
  echo {
  echo   "name": "%AGENT_NAME%",
  echo   "prompt": "!KIRO_URI!"
  echo }
)
if not exist "!KIRO_TMP!" goto :nowrite
move /y "!KIRO_TMP!" "!KIRO_TARGET!" >nul || goto :nowrite

if "%KIROIA_BIN%"=="" set "KIROIA_BIN=kiro-cli"
"%KIROIA_BIN%" --agent "%AGENT_NAME%" %*
exit /b %ERRORLEVEL%

:noname
echo kiroia: AGENT_NAME is not set, start through agent-loader 1>&2
exit /b 1

:badname
echo kiroia: invalid AGENT_NAME: %AGENT_NAME% 1>&2
exit /b 1

:noidentity
echo kiroia: AGENT_IDENTITY_FILE is not set 1>&2
exit /b 1

:unreadable
echo kiroia: unreadable identity: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1

:empty
echo kiroia: identity file is empty: %AGENT_IDENTITY_FILE% 1>&2
exit /b 1

:nohome
echo kiroia: USERPROFILE is not set and KIROIA_AGENTS_DIR is not given 1>&2
exit /b 1

:noagentsdir
echo kiroia: cannot create %KIROIA_AGENTS_DIR% 1>&2
exit /b 1

:nowrite
echo kiroia: cannot write the agent file in %KIROIA_AGENTS_DIR% 1>&2
if exist "!KIRO_TMP!" del /q "!KIRO_TMP!" >nul 2>&1
exit /b 1
