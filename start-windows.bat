@echo off
title SubMatch VAD - Stremio Addon Server
echo ================================================
echo   SubMatch VAD - Stremio Subtitle Matcher
echo ================================================
echo.

where node >nul 2>nul
if %errorlevel% neq 0 (
    echo [!] Node.js is not installed yet.
    echo     Install Node.js LTS and FFmpeg quickly via PowerShell:
    echo.
    echo     winget install OpenJS.NodeJS.LTS Gyan.FFmpeg
    echo.
    echo     Then close and re-run this script!
    pause
    exit /b 1
)

where ffmpeg >nul 2>nul
if %errorlevel% neq 0 (
    echo [!] FFmpeg not found in PATH.
    echo     The addon will still run in Consensus mode,
    echo     or install FFmpeg for full Audio VAD matching:
    echo     winget install Gyan.FFmpeg
    echo.
)

echo Starting SubMatch VAD on http://localhost:7000/configure ...
echo Press Ctrl+C to stop.
echo.
node "%~dp0src\server.js"
pause
