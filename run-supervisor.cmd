@echo off
cd /d "%~dp0"
node supervisor.js --log-file supervisor.log
