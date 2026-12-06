@echo off
setlocal EnableExtensions DisableDelayedExpansion
rem Impeccable 4.12.0 launcher, locally modified for Vertically Challenged.
rem IMPECCABLE_BIN selects an operator-trusted executable. Automatic selection
rem hashes the sibling and versioned cache against the pinned release manifest.
rem IMPECCABLE_ALLOW_DOWNLOAD=1 permits fetching a missing verified engine.
rem Keep variable assignments out of multiline blocks: cmd expands at parse time.
if not defined IMPECCABLE_SKILL_DIR set "IMPECCABLE_SKILL_DIR=%~dp0.."
if not defined IMPECCABLE_SELF set "IMPECCABLE_SELF=%~f0"
set "arch=x64"
if /I "%PROCESSOR_ARCHITECTURE%"=="ARM64" set "arch=arm64"

if not defined IMPECCABLE_BIN goto managed
for %%f in ("%IMPECCABLE_BIN%") do set "run=%%~ff"
if not exist "%run%" goto bad_override
if exist "%run%\" goto bad_override
goto run
:bad_override
echo impeccable: IMPECCABLE_BIN is not an executable file: "%IMPECCABLE_BIN%" 1>&2
exit /b 127

:managed
if not defined SystemRoot goto no_system_tools
set "system_tools=%SystemRoot%\System32"
set "version="
if exist "%~dp0VERSION" set /p version=<"%~dp0VERSION"
if not defined version goto fail
set "bin=%~dp0bin\windows-%arch%\impeccable.exe"
set "asset=impeccable-windows-%arch%.exe"
set "manifest=%~dp0engine-checksums.txt"
call :read_expected
if not defined expected if not defined expected_x64 goto no_checksum
set "run=%bin%"
call :verify_managed "%expected%" "%expected_x64%"
if not errorlevel 1 goto run
if defined IMPECCABLE_HOME goto cache_path
if not defined USERPROFILE goto no_home
set "IMPECCABLE_HOME=%USERPROFILE%\.impeccable"
:cache_path
for %%f in ("%IMPECCABLE_HOME%") do set "IMPECCABLE_HOME=%%~ff"
set "cache_version=%IMPECCABLE_HOME%\bin\%version%"
set "cached=%cache_version%\%asset%"
set "run=%cached%"
call :verify_managed "%expected%"
if not errorlevel 1 goto run
if not defined expected_x64 goto legacy_cache
set "run=%cache_version%\impeccable-windows-x64.exe"
call :verify_managed "%expected_x64%"
if not errorlevel 1 goto run
:legacy_cache
rem Older launchers, manual installs and impeccable update use the flat path.
set "run=%cache_version%\impeccable.exe"
call :verify_managed "%expected%" "%expected_x64%"
if not errorlevel 1 goto run

if not "%IMPECCABLE_ALLOW_DOWNLOAD%"=="1" goto download_disabled
if not exist "%system_tools%\curl.exe" goto curl_missing
if not defined IMPECCABLE_DOWNLOAD_BASE set "IMPECCABLE_DOWNLOAD_BASE=https://github.com/pbakaus/impeccable/releases/download"
set "download_base=%IMPECCABLE_DOWNLOAD_BASE%"
if "%download_base:~-1%"=="/" set "download_base=%download_base:~0,-1%"
set "staging_root=%cache_version%"
if exist "%staging_root%\" goto cache_ready
mkdir "%staging_root%" >nul 2>nul
if not exist "%staging_root%\" goto cache_directory_failed
:cache_ready
call :claim_staging
if errorlevel 1 goto cache_write_failed
set "part=%staging%\impeccable.exe"
rem Redirection failures do not reliably update ERRORLEVEL in cmd.exe;
rem branch on the command's failure directly.
(type nul >"%part%") 2>nul || goto staging_write_failed
set "url=%download_base%/engine-v%version%/%asset%"
if not defined expected goto fetch_x64
call :fetch_url
if not errorlevel 1 goto verify
:fetch_x64
if not defined expected_x64 goto download_failed
set "asset=impeccable-windows-x64.exe"
set "cached=%cache_version%\%asset%"
set "expected=%expected_x64%"
set "url=%download_base%/engine-v%version%/%asset%"
call :fetch_url
if errorlevel 1 goto download_failed

:verify
call :check_download
if errorlevel 1 exit /b 127
rem Mirrors the sh launcher and fails closed: a freshly downloaded binary
rem runs only after its hash matches the digest read from engine-checksums.txt.
rem An empty certutil result refuses the download instead of running an
rem unverified binary.
set "hash_target=%part%"
call :sha256
call :check_download
if errorlevel 1 exit /b 127
if not defined actual goto verify_refuse
if /I "%actual%"=="%expected%" goto place
call :discard_staging
echo impeccable: checksum mismatch downloading %asset% 1>&2
exit /b 127

:verify_refuse
call :check_download
if errorlevel 1 exit /b 127
call :discard_staging
echo impeccable: cannot verify %asset% (certutil could not hash it); refusing the unverified download 1>&2
exit /b 127

:fetch_url
set "http_status="
set "effective_url="
set "download_host="
set "fetch_result=1"
pushd "%system_tools%" >nul 2>nul || exit /b 1
rem Curl error text can contain credentials. Collect only status and redirect metadata.
rem -g keeps braces and brackets in a mirror URL literal.
"%system_tools%\curl.exe" -q -g -fsSL --connect-timeout 10 --max-time 90 --retry 2 --retry-delay 1 --retry-max-time 30 -w "%%{http_code} %%{url_effective}" -o "%part%" -- "%url%" >"%staging%\http.txt" 2>nul
set "fetch_result=%errorlevel%"
popd
for /f "usebackq tokens=1" %%a in ("%staging%\http.txt") do set "http_status=%%a"
for /f "usebackq tokens=2" %%a in ("%staging%\http.txt") do set "effective_url=%%a"
rem The effective URL can carry the mirror's credentials: do not leave it on disk.
del "%staging%\http.txt" >nul 2>nul
exit /b %fetch_result%

:read_expected
rem Sets expected (and, on ARM64, expected_x64: Windows on ARM runs x64
rem binaries) from engine-checksums.txt.
call :manifest_digest "%asset%" expected
set "expected_x64="
if "%arch%"=="arm64" call :manifest_digest impeccable-windows-x64.exe expected_x64
exit /b 0

:manifest_digest
rem Sets the variable named %2 to the digest the first engine-checksums.txt
rem line for this version and asset %1 records, empty when there is none.
set "%~2="
if not exist "%manifest%" exit /b 0
for /f "usebackq tokens=1-3" %%a in ("%manifest%") do if "%%a"=="%version%" if /I "%%b"=="%~1" if not defined %~2 set "%~2=%%c"
exit /b 0

:verify_managed
if not exist "%run%" exit /b 1
if exist "%run%\" exit /b 1
if not defined TEMP goto unverified
for %%f in ("%TEMP%") do set "staging_root=%%~ff"
call :claim_staging
if errorlevel 1 goto unverified
set "hash_target=%run%"
call :sha256
call :discard_staging
if not defined actual goto unverified
if /I "%actual%"=="%~1" exit /b 0
if /I "%actual%"=="%~2" exit /b 0
:unverified
echo impeccable: cannot verify "%run%" against "%manifest%" 1>&2
exit /b 1

:claim_staging
rem mkdir claims a directory for this invocation's download or hash output.
set "attempt=0"
:claim_retry
set /a attempt+=1
if %attempt% GTR 20 exit /b 1
set "stamp=%TIME: =0%"
set "stamp=%stamp::=%"
set "stamp=%stamp:.=%"
set "stamp=%stamp:,=%"
set "staging=%staging_root%\.impeccable.part.%stamp%-%RANDOM%%RANDOM%"
mkdir "%staging%" >nul 2>nul || goto claim_retry
exit /b 0

:sha256
rem An empty result is a verification failure.
set "actual="
pushd "%system_tools%" >nul 2>nul || exit /b 0
"%system_tools%\certutil.exe" -hashfile "%hash_target%" SHA256 >"%staging%\hash.txt" 2>nul || goto sha256_failed
popd
for /f "usebackq skip=1 delims=" %%h in ("%staging%\hash.txt") do if not defined actual set "actual=%%h"
if not defined actual exit /b 0
set "actual=%actual: =%"
exit /b 0
:sha256_failed
popd
exit /b 0

:check_download
set "download_file=%part%"
if "%~1"=="cached" set "download_file=%cached%"
if not exist "%download_file%" goto download_missing
for %%f in ("%download_file%") do if %%~zf==0 goto download_empty
exit /b 0

:download_missing
call :discard_staging
echo impeccable: download completed but the file was removed before execution (%asset%); check your antivirus quarantine or logs. Refusing to continue; do not disable protection. 1>&2
exit /b 127

:download_empty
call :discard_staging
echo impeccable: downloaded file is empty (%asset%); refusing the unverified download 1>&2
exit /b 127

:discard_staging
rem Removes this run's staging directory and whatever is left in it. Never
rem touches another run's staging directory or the cached binary.
if defined staging rd /s /q "%staging%" >nul 2>nul
exit /b 0

:place
call :check_download
if errorlevel 1 exit /b 127
if exist "%cached%\" goto place_failed
move /y "%part%" "%cached%" >nul 2>nul
if errorlevel 1 goto place_failed
call :check_download cached
if errorlevel 1 exit /b 127
set "run=%cached%"
set "hash_target=%run%"
call :sha256
call :check_download cached
if errorlevel 1 exit /b 127
call :discard_staging
if /I "%actual%"=="%expected%" goto run
echo impeccable: cannot verify the cached download at "%cached%"; refusing to run it 1>&2
exit /b 127

:place_failed
call :check_download
if errorlevel 1 exit /b 127
call :discard_staging
echo impeccable: could not cache the verified download: %asset% 1>&2
exit /b 127

:run
"%run%" %*
exit /b %errorlevel%

:no_checksum
echo impeccable: no checksum for engine %version% (%asset%) in "%manifest%"; refusing the unverified download 1>&2
exit /b 127

:cache_directory_failed
echo impeccable: engine %version% is not installed; cannot create cache directory: "%IMPECCABLE_HOME%\bin\%version%" 1>&2
goto setup_failed

:staging_write_failed
call :discard_staging

:cache_write_failed
echo impeccable: engine %version% is not installed; cannot write to cache directory: "%IMPECCABLE_HOME%\bin\%version%" 1>&2
goto setup_failed

:curl_missing
echo impeccable: cannot download engine %version%; "%system_tools%\curl.exe" is unavailable. 1>&2
goto setup_failed

:download_disabled
echo impeccable: no verified engine is available and downloads are disabled. 1>&2
goto setup_failed

:download_failed
call :discard_staging
rem Expand curl metadata after cmd has parsed command metacharacters.
setlocal EnableDelayedExpansion
if not "!http_status:~0,1!"=="5" goto download_generic
if "!http_status:~2,1!"=="" goto download_generic
rem Keep only the host, dropping userinfo and any port.
for /f "tokens=2 delims=/" %%h in ("!effective_url!") do set "download_host=%%h"
for /f "tokens=1,* delims=@" %%h in ("!download_host!") do if not "%%i"=="" set "download_host=%%i"
if "!download_host:~0,1!"=="[" goto download_ipv6
for /f "tokens=1 delims=:" %%h in ("!download_host!") do set "download_host=%%h"
goto download_server_error
:download_ipv6
for /f "tokens=1 delims=]" %%h in ("!download_host!") do set "download_host=%%h]"
:download_server_error
if /I "!download_host!"=="github.com" goto download_github
if /I "!download_host:~-11!"==".github.com" goto download_github
if /I "!download_host!"=="githubusercontent.com" goto download_github
if /I "!download_host:~-22!"==".githubusercontent.com" goto download_github
echo impeccable: could not download engine %version% (%asset%): the release server returned HTTP !http_status!. Try again later. 1>&2
exit /b 127
:download_github
echo impeccable: could not download engine %version%: GitHub's downloads are failing right now (HTTP !http_status!). This is an outage on GitHub's side, not a problem with your setup or the CLI, so updating won't help. Check https://www.githubstatus.com and run the same command again once GitHub has recovered. 1>&2
exit /b 127
:download_generic
set "http_context="
if defined http_status if not "!http_status!"=="000" set "http_context=, HTTP !http_status!"
rem Name the failure category from the exit code, as the sh launcher does.
if "%fetch_result%"=="5" set "http_context=!http_context!, proxy DNS lookup failed"
if "%fetch_result%"=="6" set "http_context=!http_context!, DNS lookup failed"
if "%fetch_result%"=="7" set "http_context=!http_context!, connection failed"
if "%fetch_result%"=="28" set "http_context=!http_context!, timed out"
if "%fetch_result%"=="35" set "http_context=!http_context!, TLS handshake failed"
if "%fetch_result%"=="47" set "http_context=!http_context!, too many redirects"
if "%fetch_result%"=="51" set "http_context=!http_context!, TLS certificate verification failed"
if "%fetch_result%"=="52" set "http_context=!http_context!, network failure"
if "%fetch_result%"=="55" set "http_context=!http_context!, network failure"
if "%fetch_result%"=="56" set "http_context=!http_context!, network failure"
if "%fetch_result%"=="58" set "http_context=!http_context!, TLS client certificate problem"
if "%fetch_result%"=="60" set "http_context=!http_context!, TLS certificate verification failed"
if "%fetch_result%"=="77" set "http_context=!http_context!, TLS CA bundle unreadable"
echo impeccable: could not download engine %version% (%asset%) (curl exit %fetch_result%!http_context!); check network access and the release URL. 1>&2
endlocal

:setup_failed
echo Engine %version% setup needs network access and write permission to "%IMPECCABLE_HOME%\bin\%version%". 1>&2
echo Set IMPECCABLE_ALLOW_DOWNLOAD=1 and run this launcher ("%~f0") with engine-probe to install it. 1>&2
echo Alternatively, set IMPECCABLE_HOME to a writable cache location, or IMPECCABLE_BIN to a preinstalled engine binary. 1>&2
exit /b 127

:no_system_tools
echo impeccable: SystemRoot is required to resolve Windows system tools. 1>&2
exit /b 127

:no_home
echo impeccable: set IMPECCABLE_HOME to a private cache directory, or set IMPECCABLE_BIN to a trusted engine. 1>&2
exit /b 127

:fail
echo impeccable: the managed engine requires a version in "%~dp0VERSION". 1>&2
exit /b 127
