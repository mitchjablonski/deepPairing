param([Parameter(Mandatory)][string]$Root, [Parameter(Mandatory)][string]$Distro)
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
  $token = [guid]::NewGuid().ToString('N')
  $linuxPath = "/root/dp767-$token"
  $sentinel = "dp767-window-$token"
  Write-Host 'Preparing Linux workspace sentinel in the owned distro'
  Invoke-Bounded 'wsl.exe' @('--distribution', $Distro, '--exec', '/bin/sh', '-c', "`"set -eu; export DEBIAN_FRONTEND=noninteractive; apt-get update -qq; apt-get install -y -qq ca-certificates libstdc++6 wget; mkdir '$linuxPath'; printf '%s' '$sentinel' > '$linuxPath/sentinel.txt'`"") 150 | Out-Null
  @{ authority = "wsl+$Distro"; path = $linuxPath; sentinel = $sentinel } | ConvertTo-Json -Compress | Set-Content -LiteralPath (Join-Path $Root 'expected.json')
  $env:WSL1_WINDOW_ROOT = $Root
  $probe = Join-Path $PSScriptRoot 'attach-probe'
  Write-Host 'Opening the Windows VS Code WSL1 folder URI'
  $gui = Start-Process $exe -ArgumentList "$common --new-window --skip-welcome --skip-release-notes --extensionDevelopmentPath=`"$probe`" --folder-uri `"vscode-remote://wsl+$Distro$linuxPath`"" -PassThru -WindowStyle Hidden
  $deadline = [DateTime]::UtcNow.AddSeconds(310)
  $connected = $false
  do {
    Start-Sleep -Seconds 2
    $proofFile = Join-Path $Root 'window-proof.json'
    if (Test-Path -LiteralPath $proofFile) {
      $proof = Get-Content -LiteralPath $proofFile -Raw | ConvertFrom-Json
      $connected = $proof.stage -ceq 'wsl1-window' -and $proof.codeVersion -ceq '1.148.0' -and
        $proof.connected -eq $true -and $proof.desktopUi -eq $true -and $proof.remoteWsl -eq $true -and
        $proof.exactFolder -eq $true -and $proof.sentinelRead -eq $true
    }
  } until ($connected -or [DateTime]::UtcNow -ge $deadline)
  if (-not $connected) { throw 'WSL1 desktop window sentinel witness did not pass' }
  Write-Host 'WSL1 desktop window read the exact Linux sentinel through workspace.fs'
} finally {
  Remove-Item Env:WSL1_WINDOW_ROOT -ErrorAction SilentlyContinue
  # Match the isolated executable path, including any detached Code children.
  $owned = @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.ExecutablePath -eq (Join-Path $codeRoot 'Code.exe') })
  foreach ($process in $owned) { Stop-Process -Id $process.ProcessId -Force -ErrorAction SilentlyContinue }
  $end = [DateTime]::UtcNow.AddSeconds(20)
  do {
    $remaining = @(Get-CimInstance Win32_Process -Filter "Name = 'Code.exe'" | Where-Object { $_.ExecutablePath -eq (Join-Path $codeRoot 'Code.exe') })
    if ($remaining.Count -eq 0) { break }
    Start-Sleep -Milliseconds 500
  } while ([DateTime]::UtcNow -lt $end)
  if ($remaining.Count -ne 0) { throw 'Owned Code processes did not stop' }
}
