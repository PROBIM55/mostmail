param([string]$Python = 'python')
$ErrorActionPreference = 'Stop'
$base = Split-Path -Parent $PSScriptRoot
Set-Location $base
# Only the standalone helper directory is included in the Tauri installer.
# No profile, development environment, tests or local certificate is bundled.
& $Python -m PyInstaller --noconfirm --clean --onedir --console --noupx  --name MostMailExchange --distpath src-tauri/resources/exchange --workpath build/exchange-work --specpath build/exchange-spec --collect-all exchangelib --collect-all tzdata --hidden-import win32timezone --hidden-import twisted.internet.iocpreactor --hidden-import twisted.internet.selectreactor --hidden-import twisted.mail.imap4 --hidden-import twisted.names.client bridge/main.py
if ($LASTEXITCODE -ne 0) { throw 'Exchange helper build failed.' }
$exe = 'src-tauri/resources/exchange/MostMailExchange/MostMailExchange.exe'
if (!(Test-Path -LiteralPath $exe -PathType Leaf)) { throw 'Exchange helper missing.' }
& $Python bridge/verify_bundle.py $exe
if ($LASTEXITCODE -ne 0) { throw 'Exchange helper self-test failed.' }
