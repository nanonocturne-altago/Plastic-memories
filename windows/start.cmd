@echo off
setlocal DisableDelayedExpansion
title Plastic memories
chcp 65001 >nul
set "NODE_OPTIONS="
"%~dp0runtime\node.exe" "--env-file-if-exists=%~dp0profile\fish-memory.env" "%~dp0app\windows\portable.mjs"
if errorlevel 1 (
    pause
    exit /b 1
)
