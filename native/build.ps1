param(
    [string]$Config = "Release",
    [string]$QtDir = "D:/Qt/5.15.2/msvc2019_64",
    [string]$VcpkgRoot = "D:/vcpkg",
    [string]$BuildDir = "",
    [switch]$SkipDeploy
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot
if ([string]::IsNullOrEmpty($BuildDir)) {
    $BuildDir = Join-Path $PSScriptRoot "build"
}

$cmake = (Get-Command cmake -ErrorAction SilentlyContinue | Select-Object -First 1).Source
if ([string]::IsNullOrEmpty($cmake)) {
    $toolsDir = Join-Path $VcpkgRoot "downloads\tools"
    if (Test-Path -LiteralPath $toolsDir) {
        $found = Get-ChildItem -Path (Join-Path $toolsDir "cmake-*\*\bin\cmake.exe") -ErrorAction SilentlyContinue
        if ($found) { $cmake = ($found | Select-Object -First 1).FullName }
    }
}
if ([string]::IsNullOrEmpty($cmake)) {
    throw "未找到 cmake.exe，请安装 CMake 或把它加入 PATH"
}
Write-Output ("cmake: " + $cmake)

Write-Output "== configure =="
& $cmake -S $PSScriptRoot -B $BuildDir -G "Visual Studio 17 2022" -A x64 `
    -DCMAKE_TOOLCHAIN_FILE="$VcpkgRoot/scripts/buildsystems/vcpkg.cmake" `
    -DVCPKG_TARGET_TRIPLET=x64-windows `
    -DCMAKE_PREFIX_PATH="$QtDir"
if ($LASTEXITCODE -ne 0) { throw "cmake configure failed" }

Write-Output "== build ($Config) =="
& $cmake --build $BuildDir --config $Config -- /nologo /v:m
if ($LASTEXITCODE -ne 0) { throw "cmake build failed" }

if (-not $SkipDeploy) {
    Write-Output "== deploy =="
    & (Join-Path $PSScriptRoot "deploy.ps1") -BuildDir $BuildDir
}

$exe = Join-Path $BuildDir "bin\$Config\Causeway.exe"
Write-Output ("done: " + $exe)
