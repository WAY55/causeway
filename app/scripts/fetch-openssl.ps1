<#
.SYNOPSIS
    准备 mingw-w64 版 OpenSSL 静态库（libssh2 的 OpenSSL 后端要用），产物放 app/vendor/openssl。

.DESCRIPTION
    Windows 上的 libssh2 默认走系统 CNG 加密后端：不支持 curve25519-sha256 与
    ssh-ed25519，ECDSA 也默认关闭，只有 diffie-hellman-* 可选。OpenSSH 9.9 起
    默认不再提供有限域 DH，于是连接会失败：

        SSH 握手失败: [Session(-5)] Unable to exchange encryption keys

    src-tauri/Cargo.toml 因此给 windows 打开了 libssh2-sys 的 openssl-on-win32，
    app/.cargo/config.toml 用 OPENSSL_DIR 指向本脚本产出的目录。

    脚本只从 MSYS2 的 mingw64 仓库取 mingw-w64-x86_64-openssl 包里的
    include/openssl 与 libssl.a / libcrypto.a，不做安装、不写注册表。

.PARAMETER Version
    MSYS2 包版本，默认 3.6.5-1（可用 `-Version latest` 自动取最新）。

.PARAMETER Mirror
    仓库地址，默认清华镜像。

.EXAMPLE
    .\scripts\fetch-openssl.ps1

.EXAMPLE
    .\scripts\fetch-openssl.ps1 -Version latest
#>
param(
    [string]$Version = "3.6.5-1",
    [string]$Mirror = "https://mirrors.tuna.tsinghua.edu.cn/msys2/mingw/mingw64",
    [string]$Dest = ""
)

$ErrorActionPreference = "Stop"

$AppDir = Split-Path -Parent $PSScriptRoot
if (-not $Dest) { $Dest = Join-Path $AppDir "vendor\openssl" }

if ($Version -eq "latest") {
    Write-Host "查询最新的 openssl 包…"
    $html = (curl.exe -sSL --max-time 60 $Mirror).ToString()
    $match = [regex]::Matches($html, 'mingw-w64-x86_64-openssl-[0-9][^"<]*?\.pkg\.tar\.zst') |
        ForEach-Object { $_.Value } |
        Where-Object { $_ -notmatch '\.sig$' } |
        Sort-Object -Unique |
        Select-Object -Last 1
    if (-not $match) { throw "没能从 $Mirror 列出 openssl 包" }
    $Version = $match -replace '^mingw-w64-x86_64-openssl-', '' -replace '\.pkg\.tar\.zst$', ''
    Write-Host "最新版本：$Version"
}

$file = "mingw-w64-x86_64-openssl-$Version-any.pkg.tar.zst"
$url = "$Mirror/$file"
$tmp = Join-Path ([System.IO.Path]::GetTempPath()) ("causeway-openssl-" + [guid]::NewGuid().ToString("N"))
New-Item -ItemType Directory -Force -Path $tmp | Out-Null

try {
    Write-Host "下载 $url"
    curl.exe -sSL --fail --max-time 300 -o (Join-Path $tmp $file) $url
    if ($LASTEXITCODE -ne 0) { throw "下载失败（$LASTEXITCODE）：$url" }

    # Windows 10 1803+ 自带的 bsdtar 支持 --zstd；老系统请先装 zstd
    tar.exe --zstd -xf (Join-Path $tmp $file) -C $tmp
    if ($LASTEXITCODE -ne 0) { throw "解压失败（$LASTEXITCODE），需要支持 --zstd 的 tar" }

    $src = Join-Path $tmp "mingw64"
    foreach ($name in @("libssl.a", "libcrypto.a")) {
        $from = Join-Path $src "lib\$name"
        if (-not (Test-Path $from)) { throw "包里缺少 $name" }
    }
    if (-not (Test-Path (Join-Path $src "include\openssl\opensslv.h"))) { throw "包里缺少 include\openssl" }

    New-Item -ItemType Directory -Force -Path (Join-Path $Dest "lib") | Out-Null
    New-Item -ItemType Directory -Force -Path (Join-Path $Dest "include") | Out-Null
    Copy-Item (Join-Path $src "lib\libssl.a") (Join-Path $Dest "lib\libssl.a") -Force
    Copy-Item (Join-Path $src "lib\libcrypto.a") (Join-Path $Dest "lib\libcrypto.a") -Force
    # 头文件整目录替换，避免旧版本残留
    if (Test-Path (Join-Path $Dest "include\openssl")) { Remove-Item (Join-Path $Dest "include\openssl") -Recurse -Force }
    Copy-Item (Join-Path $src "include\openssl") (Join-Path $Dest "include\openssl") -Recurse -Force

    $ver = (Select-String -Path (Join-Path $Dest "include\openssl\opensslv.h") -Pattern 'OPENSSL_VERSION_TEXT' |
        Select-Object -First 1).Line
    Write-Host "已就绪：$Dest"
    Write-Host "  $ver"
    Write-Host "重新构建前建议先清掉旧后端产物：cargo clean -p libssh2-sys"
}
finally {
    Remove-Item $tmp -Recurse -Force -ErrorAction SilentlyContinue
}
