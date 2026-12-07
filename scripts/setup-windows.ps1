# Dan Crawl as an always-on server on a Windows PC, for Claude on the web, the phone and Cowork.
#
# What it does, start to finish (safe to run again; it skips what is already done):
#   1. Installs Node.js, Git and Tailscale with winget, if they are missing
#   2. Downloads Dan Crawl to %USERPROFILE%\dancrawl and installs it, with its browser
#   3. Makes a secret for the connector address (kept in your Windows user settings)
#   4. Starts Dan Crawl at every login, hidden, and restarts it if it ever stops
#   5. Keeps the PC awake while plugged in, even with the lid closed
#   6. Signs in to Tailscale and opens a public https address with Tailscale Funnel
#   7. Prints your connector address and copies it to the clipboard
#
# Run it from PowerShell (it asks Windows for administrator rights once):
#   powershell -NoProfile -ExecutionPolicy Bypass -File setup-windows.ps1

$ErrorActionPreference = 'Stop'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$Port = 3003
$Repo = 'https://github.com/DrDanXD/dancrawl'
$Dir = Join-Path $env:USERPROFILE 'dancrawl'
$AppDir = Join-Path $env:LOCALAPPDATA 'DanCrawl'  # start script, log, connector address
$TaskName = 'Dan Crawl'

function Say($text) { Write-Host ''; Write-Host "== $text" -ForegroundColor Cyan }
function Have($name) { [bool](Get-Command $name -ErrorAction SilentlyContinue) }
function RefreshPath {
  $env:Path = [Environment]::GetEnvironmentVariable('Path', 'Machine') + ';' + [Environment]::GetEnvironmentVariable('Path', 'User')
}
function Check($what) { if ($LASTEXITCODE -ne 0) { throw "$what failed (exit code $LASTEXITCODE)." } }

# ---------- administrator rights, asked for once ----------
$admin = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)
if (-not $admin) {
  Write-Host 'Asking Windows for administrator rights (click Yes)...'
  Start-Process powershell -Verb RunAs -ArgumentList "-NoProfile -ExecutionPolicy Bypass -NoExit -File `"$PSCommandPath`""
  exit
}

# ---------- 1. tools ----------
Say 'Checking Node.js, Git and Tailscale'
if (-not (Have 'winget')) { throw 'winget is missing. Install "App Installer" from the Microsoft Store, then run this again.' }
$tools = @(
  @{ Command = 'node'; Id = 'OpenJS.NodeJS.LTS' },
  @{ Command = 'git'; Id = 'Git.Git' },
  @{ Command = 'tailscale'; Id = 'Tailscale.Tailscale' }
)
foreach ($tool in $tools) {
  $found = Have $tool.Command
  if (-not $found -and $tool.Command -eq 'tailscale') { $found = Test-Path (Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe') }
  if ($found) { Write-Host "  $($tool.Command): already installed"; continue }
  Write-Host "  installing $($tool.Id)..."
  winget install --id $tool.Id -e --silent --accept-package-agreements --accept-source-agreements
  if ($LASTEXITCODE -ne 0) { winget install --id $tool.Id --silent --accept-package-agreements --accept-source-agreements }
  RefreshPath
}
RefreshPath
if (-not (Have 'node')) { throw 'Node.js did not install. Install it from https://nodejs.org (LTS), then run this again.' }
if (-not (Have 'git')) { throw 'Git did not install. Install it from https://git-scm.com, then run this again.' }
$nodeMajor = [int](((node -v) -replace '^v', '').Split('.')[0])
if ($nodeMajor -lt 20) {
  Write-Host "  Node.js $nodeMajor is too old; updating..."
  winget upgrade --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements
  RefreshPath
}
$ts = (Get-Command tailscale -ErrorAction SilentlyContinue).Source
if (-not $ts) { $ts = Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
if (-not (Test-Path $ts)) { throw 'Tailscale did not install. Install it from https://tailscale.com/download, then run this again.' }

# ---------- 2. Dan Crawl ----------
Say "Installing Dan Crawl in $Dir"
# Files made from an administrator window belong to the Administrators group; tell Git that is fine.
$safe = $Dir -replace '\\', '/'
if (-not ((git config --global --get-all safe.directory) -contains $safe)) { git config --global --add safe.directory $safe }
if (Test-Path (Join-Path $Dir '.git')) {
  git -C $Dir pull --ff-only
  Check 'Updating Dan Crawl'
} else {
  git clone $Repo $Dir
  Check 'Downloading Dan Crawl'
}
Push-Location $Dir
npm.cmd install --no-audit --no-fund
Check 'npm install'
npx.cmd playwright install chromium
Check 'Installing the browser'
Pop-Location

# ---------- 3. the secret ----------
Say 'Connector secret'
$token = [Environment]::GetEnvironmentVariable('DANCRAWL_MCP_TOKEN', 'User')
if (-not $token) {
  $chars = [char[]]'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789'
  $bytes = New-Object byte[] 40
  [Security.Cryptography.RandomNumberGenerator]::Create().GetBytes($bytes)
  $token = -join ($bytes | ForEach-Object { $chars[$_ % $chars.Length] })
  [Environment]::SetEnvironmentVariable('DANCRAWL_MCP_TOKEN', $token, 'User')
  Write-Host '  made a new secret'
} else {
  Write-Host '  using the secret you already have'
}

# ---------- 4. start at login, hidden, and keep it running ----------
Say 'Starting Dan Crawl at every login'
New-Item -ItemType Directory -Force -Path $AppDir | Out-Null
$node = (Get-Command node).Source
$runner = Join-Path $AppDir 'run-dancrawl.ps1'
$log = Join-Path $AppDir 'dancrawl.log'
@"
# Started by the "$TaskName" task at login. Restarts Dan Crawl if it ever stops.
`$env:DANCRAWL_MCP_TOKEN = [Environment]::GetEnvironmentVariable('DANCRAWL_MCP_TOKEN', 'User')
Set-Location '$Dir'
while (`$true) {
  Add-Content -Path '$log' -Value ("`$(Get-Date -Format s) starting Dan Crawl")
  & '$node' src\cli.js mcp --http --host 127.0.0.1 --port $Port 2>&1 | ForEach-Object { "`$_" } | Add-Content -Path '$log'
  Start-Sleep -Seconds 5
}
"@ | Set-Content -Path $runner -Encoding UTF8

$action = New-ScheduledTaskAction -Execute 'powershell.exe' -Argument "-NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File `"$runner`""
$trigger = New-ScheduledTaskTrigger -AtLogOn -User "$env:USERDOMAIN\$env:USERNAME"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew
$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'Dan Crawl server for Claude (scripts/setup-windows.ps1)' -Force | Out-Null

# Stop an older copy (from an earlier run of this script), then start fresh.
Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
  Where-Object { $_.CommandLine -like "*src\cli.js mcp --http*--port $Port*" } |
  ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }
Start-ScheduledTask -TaskName $TaskName

$up = $false
for ($i = 0; $i -lt 45; $i++) {
  Start-Sleep -Seconds 2
  try {
    $health = Invoke-RestMethod -Uri "http://127.0.0.1:$Port/health" -TimeoutSec 3
    if ($health.status -eq 'ok') { $up = $true; break }
  } catch { }
}
if (-not $up) { throw "Dan Crawl did not start. Its log is $log" }
Write-Host "  running on http://127.0.0.1:$Port (log: $log)"

# ---------- 5. stay awake while plugged in ----------
Say 'Keeping the PC awake while plugged in'
powercfg /change standby-timeout-ac 0
powercfg /change hibernate-timeout-ac 0
powercfg /setacvalueindex SCHEME_CURRENT SUB_BUTTONS LIDACTION 0   # closing the lid does nothing (plugged in only)
powercfg /setactive SCHEME_CURRENT
Write-Host '  plugged in: never sleeps, lid closed does nothing. On battery: unchanged.'

# ---------- 6. Tailscale and the public address ----------
Say 'Tailscale'
$state = (& $ts status --json | ConvertFrom-Json).BackendState
if ($state -ne 'Running') {
  Write-Host '  Sign in to Tailscale: a browser window opens, or Ctrl+click the link printed below.' -ForegroundColor Yellow
  & $ts up
  Check 'Tailscale sign-in'
}
# Stay connected after a restart, even before anyone signs in to Windows.
$ErrorActionPreference = 'Continue'   # an older Tailscale may not know this setting; that is fine
& $ts set --unattended=true *> $null
$unattended = $LASTEXITCODE -eq 0
$ErrorActionPreference = 'Stop'
if (-not $unattended) { Write-Host '  Turn on "Run unattended" in the Tailscale menu (system tray) so it reconnects after a restart.' -ForegroundColor Yellow }

Write-Host '  opening the public address (the first time, Tailscale may print a link to allow Funnel: open it)' -ForegroundColor Yellow
& $ts funnel --bg $Port
if ($LASTEXITCODE -ne 0) { throw 'Tailscale Funnel did not start. If it printed a link to turn Funnel on, open it, then run this script again.' }

$dns = ((& $ts status --json | ConvertFrom-Json).Self.DNSName).TrimEnd('.')
$public = "https://$dns"
$connector = "$public/mcp/$token"
Set-Content -Path (Join-Path $AppDir 'connector-url.txt') -Value $connector -Encoding UTF8
try { Set-Clipboard -Value $connector } catch { }

Say 'Checking the public address'
$reachable = $false
for ($i = 0; $i -lt 30; $i++) {
  try {
    $health = Invoke-RestMethod -Uri "$public/health" -TimeoutSec 10
    if ($health.status -eq 'ok') { $reachable = $true; break }
  } catch { Start-Sleep -Seconds 4 }
}
if ($reachable) { Write-Host "  $public/health answers ok" -ForegroundColor Green }
else { Write-Host "  $public/health is not answering yet. The first certificate can take a few minutes; open it in a browser later." -ForegroundColor Yellow }

# ---------- 7. done ----------
Say 'Done'
Write-Host ''
Write-Host 'Your connector address (also on your clipboard, and saved in' (Join-Path $AppDir 'connector-url.txt') '):'
Write-Host ''
Write-Host "  $connector" -ForegroundColor Green
Write-Host ''
Write-Host 'Add it in claude.ai: Settings > Connectors > Add custom connector, name "Dan Crawl ROG", No sign-in.'
Write-Host 'Treat it like a password: anyone with it can use your Dan Crawl.'
Write-Host ''
Write-Host 'From now on: unplug, go to class, come back, plug in, open the lid. It comes back by itself.'
