@echo off
cd /d "%~dp0" || exit /b 1
if not exist "dist\server.js" (
    echo Missing dist\server.js. Run corepack pnpm run build in control-plane. 1>&2
    exit /b 1
)
node "dist\server.js"
exit /b %errorlevel%
