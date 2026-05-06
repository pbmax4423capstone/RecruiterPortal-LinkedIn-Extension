# package-extension.ps1
# Creates store-submission zips for edge/ and chrome/ variants.
# Usage: .\scripts\package-extension.ps1
# Output: dist/recruiter-linkedin-to-sf-edge-v2.7.0.zip
#         dist/recruiter-linkedin-to-sf-chrome-v2.7.0.zip

$root = Split-Path $PSScriptRoot -Parent
$version = (Get-Content "$root\edge\manifest.json" | ConvertFrom-Json).version

$distDir = "$root\dist"
if (-not (Test-Path $distDir)) { New-Item -ItemType Directory -Path $distDir | Out-Null }

function New-ExtensionZip {
    param([string]$sourceFolder, [string]$browser)

    $zipName = "recruiter-linkedin-to-sf-$browser-v$version.zip"
    $zipPath = "$distDir\$zipName"

    if (Test-Path $zipPath) { Remove-Item $zipPath -Force }

    $files = Get-ChildItem -Path $sourceFolder -File
    Compress-Archive -Path $files.FullName -DestinationPath $zipPath

    Write-Host "Created: $zipPath"
}

New-ExtensionZip -sourceFolder "$root\edge" -browser "edge"
New-ExtensionZip -sourceFolder "$root\chrome" -browser "chrome"

Write-Host ""
Write-Host "Done. Upload these files to the store dashboards:"
Write-Host "  Edge:   $distDir\recruiter-linkedin-to-sf-edge-v$version.zip"
Write-Host "  Chrome: $distDir\recruiter-linkedin-to-sf-chrome-v$version.zip"
