@echo off
chcp 65001 >nul
for /f "tokens=5" %%a in ('netstat -ano ^| findstr ":4895 " ^| findstr "LISTENING"') do (
  taskkill /F /PID %%a >nul 2>&1
  echo 已停止 Solana 代币筛选台 V2 后台服务 (PID %%a)
)
pause
