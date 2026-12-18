@echo off
rem codexia (Windows): start Codex as a roster agent with the identity as developer context.
rem Called by agent-loader, which sets AGENT_NAME and AGENT_IDENTITY_FILE; agent-loader also passes
rem the identity path as the first argument, exactly as the POSIX launcher receives it.
rem
rem Only the identity PATH travels on this command line. The projection itself is read from the
rem file by codexia.ts and reaches codex through an argv array, never through cmd.exe, which
rem parses its own command line into an 8191-character buffer.
rem
rem Fails closed: the harness is not started unless the identity is present, readable and not
rem empty. Readability is checked here as well as in codexia.ts: codexia.ts reads the projection
rem for real, but a refusal should not cost a bun start, and the two must not disagree about what
rem "the identity is usable" means.
rem Set CODEXIA_BIN to use another codex binary; otherwise codex on PATH is used.
setlocal
if "%AGENT_NAME%"=="" goto :noname
if "%AGENT_IDENTITY_FILE%"=="" goto :noidentity
if not exist "%AGENT_IDENTITY_FILE%" goto :missing
type "%AGENT_IDENTITY_FILE%" >nul 2>&1
if errorlevel 1 goto :unreadable
for %%I in ("%AGENT_IDENTITY_FILE%") do if %%~zI==0 goto :empty
bun "%~dp0codexia.ts" %*
exit /b %ERRORLEVEL%

:noname
echo codexia: AGENT_NAME is not set, start through agent-loader 1>&2
exit /b 1

:noidentity
echo codexia: AGENT_IDENTITY_FILE is not set 1>&2
exit /b 1

:missing
echo codexia: identity file is missing: "%AGENT_IDENTITY_FILE%" 1>&2
exit /b 1

:unreadable
echo codexia: unreadable identity: "%AGENT_IDENTITY_FILE%" 1>&2
exit /b 1

:empty
echo codexia: identity file is empty: "%AGENT_IDENTITY_FILE%" 1>&2
exit /b 1
