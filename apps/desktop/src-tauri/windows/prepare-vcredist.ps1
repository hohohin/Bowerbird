$ErrorActionPreference = 'Stop'
if ($env:TAURI_ENV_ARCH -and $env:TAURI_ENV_ARCH -ne 'x86_64') { return }

$vswhere = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
if (!(Test-Path -LiteralPath $vswhere -PathType Leaf)) {
    throw 'Install Visual Studio Build Tools with the Desktop development with C++ workload.'
}

$packages = & $vswhere -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -find 'VC\Redist\MSVC\*\vc_redist.x64.exe'
if ($LASTEXITCODE -ne 0 -or !$packages) {
    throw 'The Visual Studio Build Tools x64 VC++ Redistributable is required to build the Windows installer.'
}
$package = Get-Item -LiteralPath $packages |
    Sort-Object { [version]$_.VersionInfo.ProductVersion } -Descending |
    Select-Object -First 1
# Use the host shell module even when Tauri inherits PSModulePath from a different PowerShell edition.
Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
$signature = Get-AuthenticodeSignature -LiteralPath $package.FullName
if ($signature.Status -ne 'Valid' -or $signature.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Microsoft Corporation(,|$)' -or
    $package.VersionInfo.OriginalFilename -ine 'vc_redist.x64.exe') {
    throw "Expected a Microsoft-signed x64 Visual C++ Redistributable: $($package.FullName)"
}

$staging = Join-Path $PSScriptRoot '../target/nsis-prerequisites'
[void][IO.Directory]::CreateDirectory($staging)
Copy-Item -LiteralPath $package.FullName -Destination (Join-Path $staging 'vc_redist.x64.exe') -Force
Write-Host "Staged Microsoft Visual C++ x64 Redistributable $($package.VersionInfo.ProductVersion) for NSIS."
