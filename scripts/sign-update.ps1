#requires -Version 7.2
# Run locally on the Windows release machine, after installer verification.
param(
    [Parameter(Mandatory)][string]$Installer,
    [Parameter(Mandatory)][ValidatePattern('^[0-9a-fA-F]{64}$')][string]$VerifiedSha256
)
$ErrorActionPreference = 'Stop'
if (!$IsWindows) { throw 'The signing key is protected by Windows DPAPI' }
$root = Split-Path -Parent $PSScriptRoot
$file = Get-Item -LiteralPath $Installer
$version = (Get-Content -Raw -LiteralPath "$root/src-tauri/tauri.conf.json" | ConvertFrom-Json).version
if ($version -notmatch '^\d+\.\d+\.\d+$' -or $file.Name -cne "MostMail_${version}_x64-setup.exe") {
    throw 'Expected the stable Windows x64 installer for this version'
}
$tag = "mostmail-v$version"
$config = git -C $root show "${tag}:src-tauri/tauri.conf.json" | Out-String | ConvertFrom-Json
if ($LASTEXITCODE -or $config.version -ne $version) { throw 'Version differs from the release tag' }
$signing = Join-Path $env:LOCALAPPDATA 'MostMailBuild/Signing'
$pub = (Get-Content -LiteralPath "$signing/update-key.pub" -Raw).Trim()
if (!$pub -or $pub -cne $config.plugins.updater.pubkey) { throw 'Signing key mismatch' }
$sha = (Get-FileHash -LiteralPath $file.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($sha -ne $VerifiedSha256 -or
    (Get-Content -LiteralPath ($file.FullName + '.sha256') -Raw).Trim() -cne "$sha  $($file.Name)") {
    throw 'Installer differs from the verified package'
}

# Do not expose signing material in process arguments, global environment or logs.
$start = [Diagnostics.ProcessStartInfo]::new((Get-Command node.exe).Source)
$start.UseShellExecute = $false
$start.WorkingDirectory = $root
$start.CreateNoWindow = $true
$start.RedirectStandardOutput = $true
$start.RedirectStandardError = $true
$start.RedirectStandardInput = $true
foreach ($arg in @("$root/node_modules/@tauri-apps/cli/tauri.js",'signer','sign',$file.FullName)) {
    $start.ArgumentList.Add($arg)
}
$null = $start.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY_PATH')
$null = $start.Environment.Remove('NODE_OPTIONS')
$bytes = [Security.Cryptography.ProtectedData]::Unprotect(
    [IO.File]::ReadAllBytes("$signing/update-key.dpapi"), $null,
    [Security.Cryptography.DataProtectionScope]::CurrentUser)
try {
    $start.Environment['TAURI_SIGNING_PRIVATE_KEY'] = [Text.Encoding]::UTF8.GetString($bytes)
    $start.Environment['TAURI_SIGNING_PRIVATE_KEY_PASSWORD'] = ''
    $process = [Diagnostics.Process]::Start($start)
} finally {
    [Array]::Clear($bytes, 0, $bytes.Length)
    $null = $start.Environment.Remove('TAURI_SIGNING_PRIVATE_KEY')
}
try {
    $process.StandardInput.Close()
    $out = $process.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
    $err = $process.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
    if (!$process.WaitForExit(90000)) { $process.Kill(); throw 'Signer timed out' }
    [Threading.Tasks.Task]::WaitAll(@($out,$err))
    if ($process.ExitCode) { throw 'Signing failed' }
} finally {
    $process.Dispose()
}

$sig = (Get-Content -Raw -LiteralPath ($file.FullName + '.sig')).Trim()
cargo run --quiet --locked --manifest-path "$PSScriptRoot/verify-update/Cargo.toml" -- $file.FullName $pub $sig
if ($LASTEXITCODE -or (Get-FileHash -LiteralPath $file.FullName).Hash -ne $sha) {
    throw 'Update signature or checksum verification failed'
}
$manifest = Join-Path $file.DirectoryName 'latest.json'
[ordered]@{
    version = $version
    pub_date = [DateTime]::UtcNow.ToString('yyyy-MM-ddTHH:mm:ssZ')
    platforms = @{
        'windows-x86_64' = @{
            signature = $sig
            url = "https://github.com/PROBIM55/mostmail/releases/download/$tag/$($file.Name)"
        }
    }
} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $manifest -Encoding utf8NoBOM
Write-Host "Verified update description saved to $manifest"
