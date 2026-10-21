param(
    [string]$Version = "",
    [string]$Iscc = "",
    [string]$DistDir = "",
    [switch]$SkipBuild
)

$ErrorActionPreference = "Stop"
$root = Split-Path -Parent $PSScriptRoot

if ([string]::IsNullOrEmpty($Version)) {
    $cmake = Get-Content -LiteralPath (Join-Path $PSScriptRoot "CMakeLists.txt") -Raw
    if ($cmake -match 'project\s*\(\s*Causeway\s+VERSION\s+([0-9]+\.[0-9]+\.[0-9]+)') {
        $Version = $Matches[1]
    } else {
        $Version = "1.0.0"
    }
}

if ([string]::IsNullOrEmpty($Iscc)) {
    $candidates = @(
        (Join-Path $env:LOCALAPPDATA "Programs\Inno Setup 6\ISCC.exe"),
        "C:\Program Files (x86)\Inno Setup 6\ISCC.exe",
        "C:\Program Files\Inno Setup 6\ISCC.exe"
    )
    foreach ($candidate in $candidates) {
        if (Test-Path -LiteralPath $candidate) { $Iscc = $candidate; break }
    }
}
if ([string]::IsNullOrEmpty($Iscc) -or -not (Test-Path -LiteralPath $Iscc)) {
    throw "未找到 ISCC.exe（Inno Setup 6）。请先执行：winget install JRSoftware.InnoSetup"
}

if ([string]::IsNullOrEmpty($DistDir)) {
    $DistDir = Join-Path $root "dist\Causeway"
}

if (-not $SkipBuild) {
    Write-Output "== build + deploy =="
    & (Join-Path $PSScriptRoot "build.ps1")
    if ($LASTEXITCODE -ne 0) { throw "build failed" }
}

$exe = Join-Path $DistDir "Causeway.exe"
if (-not (Test-Path -LiteralPath $exe)) {
    throw ("未找到已部署的程序：{0}，请先执行 native\build.ps1" -f $exe)
}

$installerDir = Join-Path $root "dist\installer"
if (Test-Path -LiteralPath $installerDir) {
    Remove-Item -LiteralPath $installerDir -Recurse -Force
}
New-Item -ItemType Directory -Path $installerDir | Out-Null

Write-Output ("== package {0} ==" -f $Version)
& $Iscc "/DMyAppVersion=$Version" (Join-Path $PSScriptRoot "installer.iss")
if ($LASTEXITCODE -ne 0) { throw "ISCC failed" }

$setup = Join-Path $installerDir ("Causeway-Setup-{0}.exe" -f $Version)
if (-not (Test-Path -LiteralPath $setup)) { throw "安装包未生成" }

$info = Get-Item -LiteralPath $setup
$hash = (Get-FileHash -LiteralPath $setup -Algorithm SHA256).Hash
Write-Output ("installer: {0} ({1:N1} MB)" -f $info.FullName, ($info.Length / 1MB))
Write-Output ("sha256: {0}" -f $hash)
