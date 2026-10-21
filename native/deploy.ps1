param(
    [string]$BuildDir = "",
    [string]$OutputDir = "",
    [string]$QtDir = "D:\Qt\5.15.2\msvc2019_64",
    [string]$VcpkgRoot = "D:\vcpkg",
    [string]$VcRedist = ""
)

$ErrorActionPreference = "Stop"

# 默认路径由脚本位置推导，避免把工程目录写死在脚本里
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrEmpty($BuildDir)) {
    $BuildDir = Join-Path $PSScriptRoot "build"
}
if ([string]::IsNullOrEmpty($OutputDir)) {
    $OutputDir = Join-Path $root "dist\Causeway"
}
$VcpkgBin = Join-Path $VcpkgRoot "installed\x64-windows\bin"

# VC 运行库随 VS 版本变化，这里动态定位 Microsoft.VC14x.CRT
if ([string]::IsNullOrEmpty($VcRedist)) {
    $vswhere = Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio\Installer\vswhere.exe"
    $vsRoots = @()
    if (Test-Path -LiteralPath $vswhere) {
        $vsRoots += (& $vswhere -products * -property installationPath -ErrorAction SilentlyContinue)
    }
    $vsRoots += @(
        (Join-Path ${env:ProgramFiles(x86)} "Microsoft Visual Studio"),
        (Join-Path $env:ProgramFiles "Microsoft Visual Studio")
    )
    foreach ($vsRoot in $vsRoots) {
        if ([string]::IsNullOrEmpty($vsRoot) -or -not (Test-Path -LiteralPath $vsRoot)) { continue }
        $crt = Get-ChildItem -Path (Join-Path $vsRoot "*\VC\Redist\MSVC\*\x64\Microsoft.VC*.CRT") -Directory -ErrorAction SilentlyContinue |
            Sort-Object FullName -Descending | Select-Object -First 1
        if ($crt) { $VcRedist = $crt.FullName; break }
    }
    if ([string]::IsNullOrEmpty($VcRedist)) {
        Write-Warning "未定位到 Microsoft.VC14x.CRT，将跳过 VC 运行库复制（目标机需自行安装 VC++ 运行库）"
    } else {
        Write-Output ("VcRedist: " + $VcRedist)
    }
}

$exe = Join-Path $BuildDir "bin\Release\Causeway.exe"
if (-not (Test-Path -LiteralPath $exe)) {
    throw "Missing executable: $exe (build Release first)"
}

if (Test-Path -LiteralPath $OutputDir) {
    Remove-Item -LiteralPath $OutputDir -Recurse -Force
}
New-Item -ItemType Directory -Path $OutputDir | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutputDir "platforms") | Out-Null
New-Item -ItemType Directory -Path (Join-Path $OutputDir "styles") | Out-Null

Copy-Item -LiteralPath $exe -Destination $OutputDir

$qtDlls = @("Qt5Core.dll", "Qt5Gui.dll", "Qt5Widgets.dll", "Qt5Network.dll", "Qt5Concurrent.dll")
foreach ($dll in $qtDlls) {
    $source = Join-Path $QtDir "bin\$dll"
    if (-not (Test-Path -LiteralPath $source)) { throw "Missing Qt runtime: $source" }
    Copy-Item -LiteralPath $source -Destination $OutputDir
}

Copy-Item -LiteralPath (Join-Path $QtDir "plugins\platforms\qwindows.dll") -Destination (Join-Path $OutputDir "platforms")
Copy-Item -LiteralPath (Join-Path $QtDir "plugins\styles\qwindowsvistastyle.dll") -Destination (Join-Path $OutputDir "styles")

# vcpkg 版 zlib 产出 zlib1.dll（旧名 z.dll 一并兼容）
$vcpkgDlls = @("libssh2.dll", "libcrypto-3-x64.dll", "libssl-3-x64.dll", "zlib1.dll", "z.dll")
foreach ($dll in $vcpkgDlls) {
    $source = Join-Path $VcpkgBin $dll
    if (Test-Path -LiteralPath $source) {
        Copy-Item -LiteralPath $source -Destination $OutputDir
    }
}
foreach ($required in @("libssh2.dll")) {
    if (-not (Test-Path -LiteralPath (Join-Path $OutputDir $required))) {
        throw ("缺少运行库 {0}，请确认已执行 vcpkg install libssh2:x64-windows（{1}）" -f $required, $VcpkgBin)
    }
}

if (-not [string]::IsNullOrEmpty($VcRedist)) {
    $runtimeDlls = @("msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll")
    foreach ($dll in $runtimeDlls) {
        $source = Join-Path $VcRedist $dll
        if (Test-Path -LiteralPath $source) {
            Copy-Item -LiteralPath $source -Destination $OutputDir
        }
    }
}

$size = (Get-ChildItem -LiteralPath $OutputDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Output ("Deployed: {0} ({1:N1} MB)" -f $OutputDir, ($size / 1MB))
