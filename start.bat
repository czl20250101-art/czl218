@echo off
chcp 65001 >nul
cd /d "%~dp0"
echo 正在启动 Solana 代币筛选终端 V2 (http://127.0.0.1:4895)...
start "" "http://127.0.0.1:4895"
node server.mjs
pause
