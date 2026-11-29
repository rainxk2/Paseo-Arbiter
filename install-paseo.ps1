$ErrorActionPreference = 'Stop'

if (-not $IsWindows -and $PSVersionTable.PSEdition -eq 'Core') {
  throw 'This installer is for Windows. On macOS or Linux, install Paseo separately and run setup.sh.'
}

$repo = 'rainxk2/Paseo-Arbiter'
$tag = 'v0.18.1-arbiter.1'
$arch = [System.Runtime.InteropServices.RuntimeInformation]::OSArchitecture.ToString().ToLowerInvariant()
if ($arch -ne 'x64') { throw "This release only includes a Windows x64 installer; detected $arch." }
$asset = "Paseo-Setup-0.18.1-$arch.exe"
$checksumFile = Join-Path $PSScriptRoot 'installer.sha256'
$checksumLine = Get-Content -LiteralPath $checksumFile | Where-Object { $_ -match "^[a-fA-F0-9]{64}\s+$([regex]::Escape($asset))$" } | Select-Object -First 1
if (-not $checksumLine) { throw "Missing SHA-256 checksum for $asset in installer.sha256" }
$expectedHash = ($checksumLine -split '\s+')[0].ToUpperInvariant()

if (-not (Get-Command gh -ErrorAction SilentlyContinue)) {
  if (-not (Get-Command winget -ErrorAction SilentlyContinue)) { throw 'GitHub CLI is required. Install it from https://cli.github.com/ and retry.' }
  winget install --id GitHub.cli --exact --silent --accept-package-agreements --accept-source-agreements
  if ($LASTEXITCODE -ne 0) { throw 'GitHub CLI installation failed.' }
  $env:Path = "$env:ProgramFiles\GitHub CLI;$env:Path"
}
gh auth status --hostname github.com *> $null
if ($LASTEXITCODE -ne 0) {
  Write-Host 'Sign in to GitHub to download the installer from this private repository.'
  gh auth login --hostname github.com --git-protocol https --web
  if ($LASTEXITCODE -ne 0) { throw 'GitHub sign-in failed.' }
}

$tempRoot = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$downloadDir = Join-Path $tempRoot ("paseo-arbiter-" + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $downloadDir | Out-Null
try {
  gh release download $tag --repo $repo --pattern $asset --dir $downloadDir
  if ($LASTEXITCODE -ne 0) { throw "Could not download $asset. Check your access to $repo." }
  $installer = Join-Path $downloadDir $asset
  $actualHash = (Get-FileHash -LiteralPath $installer -Algorithm SHA256).Hash
  if ($actualHash -ne $expectedHash) { throw "Installer checksum mismatch for $asset." }

  Get-Process -Name Paseo -ErrorAction SilentlyContinue | Where-Object MainWindowHandle -ne 0 | ForEach-Object { [void]$_.CloseMainWindow() }
  $deadline = (Get-Date).AddSeconds(30)
  while ((Get-Process -Name Paseo -ErrorAction SilentlyContinue) -and (Get-Date) -lt $deadline) { Start-Sleep -Seconds 1 }
  if (Get-Process -Name Paseo -ErrorAction SilentlyContinue) { throw 'Paseo is still running. Close it and run setup.cmd again.' }

  $process = Start-Process -FilePath $installer -ArgumentList '/S' -Wait -PassThru -WindowStyle Hidden
  if ($process.ExitCode -ne 0) { throw "Paseo installer failed with exit code $($process.ExitCode)." }
  $entry = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
    Where-Object { $_.DisplayName -like 'Paseo*' } | Select-Object -First 1
  $app = if ($entry -and $entry.DisplayIcon) { ($entry.DisplayIcon -replace ',\d+$', '').Trim('"') } else { Join-Path $env:LOCALAPPDATA 'Programs\Paseo\Paseo.exe' }
  if (-not (Test-Path -LiteralPath $app)) { throw "Paseo was installed but the app was not found at $app." }
  Start-Process -FilePath $app
  Write-Host 'Paseo 0.18.1 installed and started. Desktop updates default to Never check.'
}
finally {
  $resolved = [IO.Path]::GetFullPath($downloadDir)
  if ($resolved.StartsWith($tempRoot, [StringComparison]::OrdinalIgnoreCase) -and (Test-Path -LiteralPath $resolved)) {
    Remove-Item -LiteralPath $resolved -Recurse -Force
  }
}
