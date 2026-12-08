@echo off
rem Publishes Chiptune DJ to Cloudflare from this Windows checkout (with the Chiptune.app snapshot in work\).
rem Double-click it, or run it from a terminal. Wrangler opens the browser once to sign in.
cd /d "%~dp0"
node -e "process.exit(+process.versions.node.split(String.fromCharCode(46))[0] < 24)" || (echo Node.js 24 or newer is required: https://nodejs.org & pause & exit /b 1)
call npx --yes wrangler@4 whoami | findstr /C:"You are logged in" >nul || call npx --yes wrangler@4 login || goto fail
rem Installs the Windows build tools (the folder may hold Linux ones from the Claude workspace).
call npm ci || goto fail
call npm run deploy || goto fail
echo.
echo Deploy done: https://chiptune-dj.risingpixel.workers.dev/
pause
exit /b 0
:fail
echo.
echo Deploy failed, see the messages above.
pause
exit /b 1
