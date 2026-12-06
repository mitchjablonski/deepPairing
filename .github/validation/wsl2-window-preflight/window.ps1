param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Distro,
      [Parameter(Mandatory)][string]$Packet, [Parameter(Mandatory)][string]$Renderer)
$ErrorActionPreference = 'Stop'
# Every process launched here is bounded; the GUI is cleaned before caller unregisters WSL.
function Invoke-Bounded([string]$File, [string[]]$Arguments, [int]$Seconds = 90) {
  $id = [guid]::NewGuid().ToString('N')
  $stdout = Join-Path $Root "$id.stdout"
  $stderr = Join-Path $Root "$id.stderr"
  $p = Start-Process -FilePath $File -ArgumentList $Arguments -PassThru -WindowStyle Hidden -RedirectStandardOutput $stdout -RedirectStandardError $stderr
  if (-not $p.WaitForExit($Seconds * 1000)) {
    & taskkill.exe /PID $p.Id /T /F | Out-Null
    throw 'Owned command timed out'
  }
  if ($p.ExitCode -ne 0) { throw "Owned command failed with exit $($p.ExitCode)" }
  return (Get-Content -LiteralPath $stdout -Raw)
}
$codeRoot = Join-Path $Root 'code'
$data = Join-Path $Root 'user-data'
$extensions = Join-Path $Root 'extensions'
$zip = Join-Path $Root 'code.zip'
$gui = $null
$fixture = $false
function Invoke-Fixture([string]$Action, [int]$Seconds) {
  Invoke-Bounded 'wsl.exe' @('--distribution', $Distro, '--exec',
    '/root/dp767-activation/node', '/root/dp767-activation/wsl-controller.mjs', $Action, $linuxPath) $Seconds
}
try {
  Write-Host 'Preparing pinned Windows VS Code'
  Invoke-WebRequest 'https://update.code.visualstudio.com/1.148.0/win32-x64-archive/stable' -OutFile $zip -TimeoutSec 90
  Expand-Archive -LiteralPath $zip -DestinationPath $codeRoot
  $exe = Join-Path $codeRoot 'Code.exe'
  $cli = Join-Path $codeRoot 'bin/code.cmd'
  New-Item -ItemType Directory -Path (Join-Path $data 'User'), $extensions | Out-Null
  '{"telemetry.telemetryLevel":"off","extensions.autoUpdate":false,"extensions.autoCheckUpdates":false,"update.mode":"none","security.workspace.trust.enabled":false}' | Set-Content -LiteralPath (Join-Path $data 'User/settings.json')
  $common = "--user-data-dir `"$data`" --extensions-dir `"$extensions`" --disable-telemetry"
  function Invoke-Code([string]$Command, [int]$Seconds = 90) {
    Invoke-Bounded $env:ComSpec @('/d', '/s', '/c', "`"`"$cli`" $common $Command`"") $Seconds
  }
  $version = Invoke-Code '--version'
  if (($version -split '\r?\n')[0].Trim() -cne '1.148.0' -or $version -notmatch '(?m)^x64\s*$') { throw 'Unexpected VS Code version or architecture' }
  Invoke-Code '--install-extension ms-vscode-remote.remote-wsl@0.104.3 --force' 120 | Out-Null
  $installed = Invoke-Code '--list-extensions --show-versions'
  if (@($installed -split '\r?\n' | Where-Object { $_.Trim() -ceq 'ms-vscode-remote.remote-wsl@0.104.3' }).Count -ne 1) { throw 'Unexpected Remote WSL version' }
  Write-Host 'Verified VS Code 1.148.0 x64 and official Remote WSL 0.104.3'
  $commit = ($version -split '\r?\n')[1].Trim()
  if ($commit -cnotmatch '^[0-9a-f]{40}$') { throw 'Invalid Windows VS Code commit' }
  if ((Get-Content (Join-Path $Packet 'product-sha') -Raw).Trim() -cne '3754ca060f7b5f06965d5efe6f572b85d44e119f') { throw 'Product SHA mismatch' }
  $checks = @(Get-Content (Join-Path $Packet 'checksums'))
  foreach ($name in @('product.vsix', 'probe.vsix', 'product-sha')) {
    $hash = (Get-FileHash (Join-Path $Packet $name) -Algorithm SHA256).Hash.ToLowerInvariant()
    if (@($checks | Where-Object { $_ -ceq "$hash  $name" }).Count -ne 1) { throw 'Downloaded packet SHA256 mismatch' }
  }
  Write-Host 'Verified downloaded VSIX packet hashes and exact product SHA'
  $token = [guid]::NewGuid().ToString('N')
  $linuxPath = "/root/dp767-$token"
  $sentinel = "dp767-window-$token"
  Write-Host 'Preparing Linux workspace sentinel in the owned distro'
  Invoke-Bounded 'wsl.exe' @('--distribution', $Distro, '--exec', '/bin/sh', '-c', "`"set -eu; export DEBIAN_FRONTEND=noninteractive; apt-get update -qq; apt-get install -y -qq ca-certificates libstdc++6 wget; mkdir '$linuxPath'; printf '%s' '$sentinel' > '$linuxPath/sentinel.txt'`"") 150 | Out-Null
  @{ authority = "wsl+$Distro"; path = $linuxPath; sentinel = $sentinel } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $Root 'expected.json')
  $env:WSL2_WINDOW_ROOT = $Root
  $probe = Join-Path $PSScriptRoot 'attach-probe'
  Write-Host 'Opening the Windows VS Code WSL2 folder URI'
  $gui = Start-Process $exe -ArgumentList "$common --new-window --skip-welcome --skip-release-notes --extensionDevelopmentPath=`"$probe`" --folder-uri `"vscode-remote://wsl+$Distro$linuxPath`"" -PassThru -WindowStyle Hidden
  $deadline = [DateTime]::UtcNow.AddSeconds(310)
  $connected = $false
  do {
    Start-Sleep -Seconds 2
    $proofFile = Join-Path $Root 'window-proof.json'
    if (Test-Path -LiteralPath $proofFile) {
      $proof = Get-Content -LiteralPath $proofFile -Raw | ConvertFrom-Json
      $connected = $proof.stage -ceq 'wsl2-window' -and $proof.codeVersion -ceq '1.148.0' -and
        $proof.connected -eq $true -and $proof.desktopUi -eq $true -and $proof.remoteWsl -eq $true -and
        $proof.exactFolder -eq $true -and $proof.sentinelRead -eq $true
    }
  } until ($connected -or [DateTime]::UtcNow -ge $deadline)
  if (-not $connected) { throw 'WSL2 desktop window sentinel witness did not pass' }
  Write-Host 'WSL2 desktop window read the exact Linux sentinel through workspace.fs'
  # Reuse the prior SSH validation's matching server CLI pattern in this distro.
  # This is a validation route, not a documented WSL installation claim.
  $packetLinux = (Invoke-Bounded 'wsl.exe' @('--distribution', $Distro, '--exec', 'wslpath', '-a', '-u', "`"$Packet`"")).Trim()
  if ($packetLinux -cnotmatch '^/[A-Za-z0-9_./ -]+$') { throw 'Unexpected path for the owned WSL package packet' }
  $installScript = @'
set -eu
umask 077
mkdir /root/dp767-activation
cp -R 'PACKET'/product.vsix 'PACKET'/probe.vsix 'PACKET'/product-sha 'PACKET'/checksums 'PACKET'/node 'PACKET'/product 'PACKET'/wsl-controller.mjs 'PACKET'/product-observer.cjs /root/dp767-activation/
cd /root/dp767-activation
sha256sum --check --status checksums
chmod 700 node
test "$(cat product-sha)" = 3754ca060f7b5f06965d5efe6f572b85d44e119f
server=
for base in /root/.vscode-server/bin/COMMIT /root/.vscode-server/cli/servers/Stable-COMMIT/server; do
  if test -x "$base/bin/code-server"; then server="$base/bin/code-server"; break; fi
done
test -n "$server"
"$server" --install-extension /root/dp767-activation/product.vsix --force --do-not-sync
"$server" --install-extension /root/dp767-activation/probe.vsix --force --do-not-sync
"$server" --list-extensions --show-versions > installed.txt
test "$(grep -Fxc dp-validation.deeppairing-vscode@0.0.1 installed.txt)" = 1
test "$(grep -Fxc dp.wsl2-workspace-probe@0.0.1 installed.txt)" = 1
printf '%s' 'EXPECTED' > expected.json
'@
  $expectedJson = @{ path = $linuxPath; sentinel = $sentinel } | ConvertTo-Json -Compress
  $installScript = $installScript.Replace('PACKET', $packetLinux).Replace('COMMIT', $commit).Replace('EXPECTED', $expectedJson)
  # Encode shell text to avoid Windows argument quoting changing Linux commands.
  $encoded = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes(($installScript -replace "`r", '')))
  Invoke-Bounded 'wsl.exe' @('--distribution', $Distro, '--exec', '/bin/sh', '-c', "`"printf %s '$encoded' | base64 -d | /bin/sh`"") 120 | Out-Null
  Write-Host 'Installed and registered exact product VSIX in matching owned WSL server'
  $owned = @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.ExecutablePath -eq $exe })
  foreach ($process in $owned) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }
  $end = [DateTime]::UtcNow.AddSeconds(20)
  do {
    $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.ExecutablePath -eq $exe })
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $end)
  if ($remaining.Count -ne 0) { throw 'Owned Code restart did not drain' }
  $fixture = $true
  $prepared = Invoke-Fixture 'prepare' 70 | ConvertFrom-Json
  if ($prepared.prepared -ne $true -or $prepared.controlsPassed -ne $true) { throw 'Synthetic daemon fixture did not pass' }
  Write-Host 'Prepared the owned Linux fixture and observed its positive controls'
  $renderArgs = @($Renderer, $exe, $data, $extensions, $probe, $Distro, $linuxPath, $Root)
  $quoted = @($renderArgs | ForEach-Object { '"' + $_ + '"' })
  $rendererFailed = $false
  try {
    Invoke-Bounded 'node.exe' $quoted 400 | Out-Null
  } catch {
    $rendererFailed = $true
  }
  $companionFile = Join-Path $Root 'companion-proof.json'
  if (Test-Path -LiteralPath $companionFile) {
    $companion = Get-Content -LiteralPath $companionFile -Raw | ConvertFrom-Json
    if ($companion.passed -ne $true -and $companion.failurePhase -cmatch '^[a-z-]+$') {
      Write-Host "Companion renderer failed at stage $($companion.failurePhase)"
    }
  }
  $json = Invoke-Bounded 'wsl.exe' @('--distribution', $Distro, '--exec', '/bin/cat', '/root/dp767-activation/proof.json') 10
  $activation = $json | ConvertFrom-Json
  $json | Set-Content (Join-Path $Root 'activation-proof.json')
  $activated = $activation.stage -ceq 'wsl2-vsix-activation' -and $activation.codeVersion -ceq '1.148.0'
  foreach ($field in @('remoteWsl','desktopUi','workspaceExtension','linuxWorkspace','sentinelRead','productIdentity','productWorkspace','productInstalledPath','activateResolved','productActive')) {
    $activated = $activated -and $activation.$field -eq $true
  }
  if (-not $activated) { throw 'WSL2 workspace-host product activation did not pass' }
  Write-Host 'WSL2 workspace host resolved exact product activate() and reports isActive'
  if ($rendererFailed -or $companion.stage -cne 'wsl2-companion-read' -or $companion.passed -ne $true) {
    throw 'WSL2 Companion renderer witness did not pass'
  }
} finally {
  Remove-Item Env:WSL2_WINDOW_ROOT -ErrorAction SilentlyContinue
  # Match the isolated executable path, including any detached Code children.
  try {
    $owned = @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.ExecutablePath -eq (Join-Path $codeRoot 'Code.exe') })
    foreach ($process in $owned) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }
    $end = [DateTime]::UtcNow.AddSeconds(20)
    do {
      $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.ExecutablePath -eq (Join-Path $codeRoot 'Code.exe') })
      if ($remaining.Count -eq 0) { break }
      Start-Sleep -Milliseconds 500
    } while ([DateTime]::UtcNow -lt $end)
    if ($remaining.Count -ne 0) { throw 'Owned Code processes did not stop' }
  } finally {
    if ($fixture) {
      $stopped = Invoke-Fixture 'stop' 20 | ConvertFrom-Json
      if ($stopped.stopped -ne $true) { throw 'Owned fixture did not stop' }
    }
  }
}
