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

echo ============================================
echo  发布新版本（升版本 -^> 提交 -^> 打 tag -^> 生成 Release）
echo  直接回车 = patch（0.5.1 -^> 0.5.2）
echo  也可输入 minor / major / 0.6.0
echo ============================================
set "BUMP=patch"
set /p "BUMP=版本变化 [回车=patch]: "
if "%BUMP%"=="" set "BUMP=patch"

echo.
echo 正在发布 %BUMP% ...
"%NODE_EXE%" scripts\publish.mjs --release %BUMP%
echo.
pause
