$ErrorActionPreference = 'Stop'
if ($env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Hosted CI only' }
$root = Join-Path $env:RUNNER_TEMP ("dp-0191-" + [guid]::NewGuid())
New-Item -ItemType Directory -Path $root | Out-Null
Set-Location $root
$env:HOME = $root
$env:USERPROFILE = $root
$env:TEMP = $root
$env:TMP = $root
$env:TMPDIR = $root
$env:npm_config_registry = 'https://registry.npmjs.org'
$env:npm_config_audit = 'false'
$env:npm_config_fund = 'false'
$env:DEEPPAIRING_NO_OPEN = '1'
$env:DEEPPAIRING_PROJECT_ROOT = $root
$env:CLAUDE_PROJECT_DIR = $root
$env:npm_config_cache = Join-Path $root 'metadata'
foreach ($pkg in '@deeppairing/shared', '@deeppairing/mcp-server', 'deeppairing') {
  $v = npm view "$pkg@latest" version
  if ($LASTEXITCODE -or "$v".Trim() -ne '0.1.91') { throw "Unexpected latest version of $pkg" }
  Write-Output "$pkg latest $v"
}
$guides = @{}
foreach ($case in 'bare','scoped') {
  $env:npm_config_cache = Join-Path $root $case
  if (Test-Path $env:npm_config_cache) { throw 'Cache not empty' }
  $argsForNpx = if ($case -eq 'bare') { @('-y','deeppairing@0.1.91') } else { @('-y','-p','@deeppairing/mcp-server@0.1.91','deeppairing') }
  $version = npx @argsForNpx --version
  if ($LASTEXITCODE -or "$version".Trim() -ne '0.1.91') { throw "Unexpected $case version" }
  $guide = npx @argsForNpx guide
  if ($LASTEXITCODE -or ($guide -join ' ') -notmatch 'QUICK START' -or ($guide -join ' ') -notmatch 'mcp-server@0\.1\.91') { throw "Invalid $case guide" }
  $guides[$case] = $guide -join "`n"
  Write-Output "$case version $version and pinned guide OK"
}
if ($guides.bare -cne $guides.scoped) { throw 'Guide mismatch' }
$env:npm_config_cache = Join-Path $root 'direct'
npm install --prefix ./install --no-audit --no-fund deeppairing@0.1.91
if ($LASTEXITCODE) { exit 1 }
node -e "for (const p of ['deeppairing','@deeppairing/mcp-server','@deeppairing/shared']) require('assert').strictEqual(require('./install/node_modules/'+p+'/package.json').version,'0.1.91')"
if ($LASTEXITCODE) { exit 1 }
foreach ($script in './install/node_modules/deeppairing/bin/deeppairing.js','./install/node_modules/@deeppairing/mcp-server/dist/cli/init.js') {
  $v = node $script --version
  if ($LASTEXITCODE -or "$v".Trim() -ne '0.1.91') { throw 'Direct CLI mismatch' }
  $directGuide = node $script guide
  if ($LASTEXITCODE -or ($directGuide -join "`n") -cne $guides.bare) { throw 'Direct guide mismatch' }
}
Write-Output 'Direct wrapper and scoped CLI, all three versions and four guides agree'
