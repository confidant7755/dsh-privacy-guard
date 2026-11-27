@echo off
setlocal
chcp 65001 >nul
cd /d "%~dp0"

set "NODE_EXE="
for /f "delims=" %%i in ('where node 2^>nul') do if not defined NODE_EXE set "NODE_EXE=%%i"
if not defined NODE_EXE if exist "%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe" set "NODE_EXE=%USERPROFILE%\.dsh\dsh-runtimes\dsh-primary-runtime\dependencies\node\bin\node.exe"
if not defined NODE_EXE (
  echo 找不到 node，请先安装 Node.js 或设置 PATH。
  pause
  exit /b 1
)

if not exist "%USERPROFILE%\.dsh\github-token" (
  echo 缺少 token 文件：%USERPROFILE%\.dsh\github-token
  echo 先创建一枚 classic PAT（勾 repo 和 workflow），把 token 只写这一行存进去。
  pause
  exit /b 1
)

echo ============================================
echo  同步当前代码到 GitHub（不改版本号）
echo ============================================
"%NODE_EXE%" scripts\publish.mjs %*
echo.
echo 完成。若上面没有报错，刷新 https://github.com/confidant7755/dsh-privacy-guard 即可看到新提交。
echo.
pause
