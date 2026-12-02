# Causeway Tauri 构建脚本（Windows / MSYS2 GNU 工具链）
#
# 本机约束：账户不在 Administrators 组，无法安装 MSVC 生成工具，
# 因此使用 rustup 的 x86_64-pc-windows-gnu 目标 + MSYS2 的 mingw64 工具链，
# 两者都装在各用户目录，不需要管理员权限。
#
# 依赖位置（已被脚本自动探测，可用参数覆盖）：
#   Rust        %USERPROFILE%\.rustup\toolchains\stable-x86_64-pc-windows-gnu
#   MinGW gcc   D:\tools\msys64\mingw64\bin      （gcc 16.1.0 + binutils 2.47）
#   Node        C:\Users\<user>\.workbuddy\binaries\node\versions\22.22.2-6
#
# 用法：
#   .\build.ps1               # 构建 release 可执行文件
#   .\build.ps1 -Bundle       # 构建并打包安装程序（NSIS）
#   .\build.ps1 -Dev          # 开发模式启动（vite dev server + tauri）
#
# 注意：必须经由 `tauri build` 构建。直接 `cargo build --release` 会缺少
# `tauri/custom-protocol` 特性，产物把 devUrl（http://localhost:1420）当页面地址，
# 安装后 WebView 报「拒绝连接」。若确需手工 cargo 构建，要加 --features custom-protocol。

param(
    [switch]$Bundle,
    [switch]$Dev,
    [string]$MingwBin = "D:\tools\msys64\mingw64\bin"
)

$ErrorActionPreference = "Stop"
$AppDir = Split-Path -Parent $MyInvocation.MyCommand.Path
$CargoBin = Join-Path $env:USERPROFILE ".cargo\bin"

function Assert-Path([string]$Path, [string]$What) {
    if (-not (Test-Path -LiteralPath $Path)) {
        throw "缺少 $What：$Path"
    }
}

Assert-Path $CargoBin "Rust 工具目录"
Assert-Path (Join-Path $MingwBin "gcc.exe") "MinGW gcc"
Assert-Path (Join-Path $MingwBin "dlltool.exe") "MinGW dlltool"

$env:PATH = "$CargoBin;$MingwBin;$env:PATH"

Write-Host "== 工具链 ==" -ForegroundColor Cyan
& rustc --version
& gcc --version | Select-Object -First 1
& node --version

Push-Location $AppDir
try {
    if (-not (Test-Path "node_modules")) {
        Write-Host "== 安装前端依赖 ==" -ForegroundColor Cyan
        npm install --no-audit --no-fund
    }

    if ($Dev) {
        # vite 由 tauri.conf.json 的 beforeDevCommand 拉起，这里不要再自己启一遍；
        # 另外 PowerShell 5.1 没有 `&` 后台运算符，写成 `npm run dev &` 会直接语法报错。
        npx tauri dev
        return
    }

    Write-Host "== 构建前端 ==" -ForegroundColor Cyan
    npm run build

    $tauriArgs = @("tauri", "build", "--target", "x86_64-pc-windows-gnu")
    if (-not $Bundle) {
        # 只出可执行文件，跳过安装程序打包
        $tauriArgs += @("--no-bundle")
    }
    Write-Host "== 构建应用 ==" -ForegroundColor Cyan
    npx @tauriArgs

    $exe = Join-Path $AppDir "src-tauri\target\x86_64-pc-windows-gnu\release\causeway.exe"
    if (Test-Path $exe) {
        $size = [math]::Round((Get-Item $exe).Length / 1MB, 1)
        Write-Host "== 完成：$exe（$size MB）" -ForegroundColor Green
    }
}
finally {
    Pop-Location
}
