param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][string]$Version
)

$ErrorActionPreference = "Stop"
$Package = Get-Item -LiteralPath $Installer
if ($Package.VersionInfo.ProductVersion -ne $Version) {
    throw "NSIS embedded product version differs from the release configuration."
}
$Unpack = (Get-Command 7z -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
$TempDir = Join-Path ([IO.Path]::GetTempPath()) ("bowerbird-check-" + [Guid]::NewGuid().ToString("N"))
$DesktopExe = Join-Path $TempDir "bowerbird-desktop.exe"
$RedistExe = Join-Path $TempDir "vc_redist.x64.exe"
[void][IO.Directory]::CreateDirectory($TempDir)
try {
    & $Unpack e $Package.FullName "-o$TempDir" bowerbird-desktop.exe '-ir!vc_redist.x64.exe' -y | Out-Null
    if ($LASTEXITCODE -ne 0 -or -not [IO.File]::Exists($DesktopExe)) {
        throw "Cannot extract the desktop executable from the NSIS installer."
    }
    if (-not [IO.File]::Exists($RedistExe)) {
        throw "The NSIS installer must include the VC++ x64 Redistributable."
    }
    Import-Module (Join-Path $PSHOME 'Modules/Microsoft.PowerShell.Security/Microsoft.PowerShell.Security.psd1')
    $Signature = Get-AuthenticodeSignature -LiteralPath $RedistExe
    if ($Signature.Status -ne 'Valid' -or $Signature.SignerCertificate.Subject -notmatch '(^|,\s*)CN=Microsoft Corporation(,|$)' -or
        (Get-Item -LiteralPath $RedistExe).VersionInfo.OriginalFilename -ine 'vc_redist.x64.exe') {
        throw "The NSIS installer must contain a Microsoft-signed VC++ x64 Redistributable."
    }
    if ((Get-Item -LiteralPath $DesktopExe).VersionInfo.ProductVersion -ne $Version) {
        throw "Packaged desktop version differs from the release configuration."
    }
    $Reader = [IO.BinaryReader]::new([IO.File]::OpenRead($DesktopExe))
    try {
        $Reader.BaseStream.Position = 0x3c
        $Reader.BaseStream.Position = $Reader.ReadUInt32()
        if ($Reader.ReadUInt32() -ne 0x4550 -or $Reader.ReadUInt16() -ne 0x8664) {
            throw "The packaged desktop build must target Windows x64."
        }
    }
    finally { $Reader.Dispose() }
}
finally {
    [IO.File]::Delete($DesktopExe)
    [IO.File]::Delete($RedistExe)
    [IO.Directory]::Delete($TempDir)
}
