@echo off
chcp 65001 >nul
cd /d "S:\工作表\接单流程系统\服务端版_交付_20261214"
echo 正在存档当前所有文件...
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0auto-history.ps1"
echo 存档完成，可关闭本窗口。
pause
