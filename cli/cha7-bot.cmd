@echo off
rem cha7 bot on Windows: builds the CLI once if needed, then runs "cha7 bot" with any options given.
if not exist "%~dp0dist\cha7.mjs" (
  pushd "%~dp0.."
  call npm install --no-audit --no-fund
  call npm run build:cli
  popd
)
node "%~dp0dist\cha7.mjs" bot %*
