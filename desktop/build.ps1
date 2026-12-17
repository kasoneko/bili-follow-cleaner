$ErrorActionPreference = 'Stop'
$repo = Split-Path -Parent $PSScriptRoot
$sdkVersion = '1.0.4402.50'
$sdkHash = 'CE932A5FC2E49A050839434EEC3D31F8FF0B7CB8E2FFCC79CB541B256F4B1F2B'
$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (-not (Test-Path -LiteralPath $vswhere)) {
    throw 'Install Visual Studio 2022 Build Tools with the Desktop development with C++ workload.'
}
$visualStudio = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $visualStudio) {
    throw 'Visual Studio C++ x64 tools were not found.'
}
Get-Command node.exe -ErrorAction Stop | Out-Null

Push-Location -LiteralPath $repo
try {
    $build = 'dist/build'
    $sdk = "$build/webview2"
    New-Item -ItemType Directory -Force -Path $build, $sdk | Out-Null
    $package = "$build/webview2-$sdkVersion.nupkg"
    if (-not (Test-Path -LiteralPath $package)) {
        $download = "$package.download"
        $url = "https://api.nuget.org/v3-flatcontainer/microsoft.web.webview2/$sdkVersion/microsoft.web.webview2.$sdkVersion.nupkg"
        curl.exe --fail --location --silent --show-error --ssl-revoke-best-effort --retry 1 --connect-timeout 15 --max-time 60 --output $download $url
        if ($LASTEXITCODE -ne 0) { throw "Could not download the WebView2 SDK from NuGet." }
        if ((Get-FileHash -LiteralPath $download).Hash -ne $sdkHash) {
            throw 'The downloaded WebView2 SDK checksum differs from the expected package.'
        }
        Move-Item -LiteralPath $download -Destination $package
    }
    if ((Get-FileHash -LiteralPath $package).Hash -ne $sdkHash) {
        throw "Replace $package with the official WebView2 SDK package before building."
    }
    tar.exe -xf $package -C $sdk
    if ($LASTEXITCODE -ne 0) { throw 'Could not extract the WebView2 SDK.' }
    node.exe desktop/prepare-assets.mjs
    if ($LASTEXITCODE -ne 0) { throw 'Could not prepare the desktop resources.' }

    $vcvars = Join-Path $visualStudio 'VC\Auxiliary\Build\vcvars64.bat'
    $command = @"
@echo off
call "$vcvars" >nul
if errorlevel 1 exit /b 1
rc.exe /nologo /fo dist\build\app.res desktop\resources.rc
if errorlevel 1 exit /b 1
cl.exe /nologo /std:c++20 /permissive /EHsc /O2 /MT /W4 /utf-8 /DUNICODE /D_UNICODE /D_WIN32_WINNT=0x0A00 ^
    /I dist\build\webview2\build\native\include ^
    /Fo:dist\build\main.obj /Fe:dist\BiliFollowCleaner-win-x64.exe desktop\main.cpp dist\build\app.res ^
    /link /SUBSYSTEM:WINDOWS /MANIFEST:NO dist\build\webview2\build\native\x64\WebView2LoaderStatic.lib ^
    ole32.lib oleaut32.lib user32.lib gdi32.lib shell32.lib shlwapi.lib version.lib advapi32.lib
"@
    Set-Content -LiteralPath "$build/compile.cmd" -Value $command -Encoding Default
    & $env:ComSpec /d /c 'dist\build\compile.cmd'
    if ($LASTEXITCODE -ne 0) { throw 'The desktop build failed.' }
    Get-Item -LiteralPath 'dist/BiliFollowCleaner-win-x64.exe'
} finally {
    Pop-Location
}
