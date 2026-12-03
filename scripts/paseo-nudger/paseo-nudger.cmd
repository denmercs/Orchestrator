@echo off
REM Portable Paseo nudger. Prefer --once so a 2-minute scheduled task cannot overlap.
node "%~dp0paseo-nudger.mjs" %*
