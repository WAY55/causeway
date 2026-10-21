param(
    [string]$BuildDir = "D:\ssh-mcp\native\build",
    [string]$OutputDir = "D:\ssh-mcp\dist\Causeway",
    [string]$QtDir = "D:\Qt\5.15.2\msvc2019_64",
    [string]$VcpkgBin = "D:\vcpkg\installed\x64-windows\bin",
    [string]$VcRedist = "D:\Microsoft Visual Studio\BuildTools\VC\Redist\MSVC\14.44.35112\x64\Microsoft.VC143.CRT"
)

$ErrorActionPreference = "Stop"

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

$vcpkgDlls = @("libssh2.dll", "libcrypto-3-x64.dll", "libssl-3-x64.dll", "z.dll")
foreach ($dll in $vcpkgDlls) {
    $source = Join-Path $VcpkgBin $dll
    if (Test-Path -LiteralPath $source) {
        Copy-Item -LiteralPath $source -Destination $OutputDir
    }
}

$runtimeDlls = @("msvcp140.dll", "msvcp140_1.dll", "vcruntime140.dll", "vcruntime140_1.dll")
foreach ($dll in $runtimeDlls) {
    $source = Join-Path $VcRedist $dll
    if (Test-Path -LiteralPath $source) {
        Copy-Item -LiteralPath $source -Destination $OutputDir
    }
}

$size = (Get-ChildItem -LiteralPath $OutputDir -Recurse -File | Measure-Object -Property Length -Sum).Sum
Write-Output ("Deployed: {0} ({1:N1} MB)" -f $OutputDir, ($size / 1MB))
