# Register an hourly Windows Scheduled Task for trendshift-hunter (100% silent via wscript.exe, zero console flash)
$taskName = "TrendshiftHunterHourly"
$root = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$logDir = Join-Path $root "logs"
New-Item -ItemType Directory -Path $logDir -Force | Out-Null

$runner = @"
`$OutputEncoding = [Console]::OutputEncoding = [Text.Encoding]::UTF8
`$env:NO_PROXY = '127.0.0.1,localhost'
try {
    `$c = New-Object System.Net.Sockets.TcpClient
    `$iar = `$c.BeginConnect('127.0.0.1', 7890, `$null, `$null)
    if (`$iar.AsyncWaitHandle.WaitOne(500, `$false) -and `$c.Connected) {
        `$c.EndConnect(`$iar)
        if (-not `$env:HTTP_PROXY)  { `$env:HTTP_PROXY  = 'http://127.0.0.1:7890' }
        if (-not `$env:HTTPS_PROXY) { `$env:HTTPS_PROXY = 'http://127.0.0.1:7890' }
    }
    `$c.Close()
} catch {}

Set-Location '$root'
"=== `$(Get-Date -Format 'yyyy-MM-dd HH:mm:ss') ===" | Out-File -FilePath '$logDir\hunter.log' -Append -Encoding UTF8
& node --use-env-proxy src\cli.mjs hunt 2>&1 | Out-File -FilePath '$logDir\hunter.log' -Append -Encoding UTF8
"@

$runnerPath = Join-Path $root "scripts\run-scheduled.ps1"
Set-Content -Path $runnerPath -Value $runner -Encoding UTF8

# WScript launcher (GUI subsystem + window style 0) prevents the brief console window flash
$vbs = @"
Set sh = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File ""$runnerPath"""
sh.Run cmd, 0, False
"@

$vbsPath = Join-Path $root "scripts\run-scheduled.vbs"
Set-Content -Path $vbsPath -Value $vbs -Encoding ASCII

$action = New-ScheduledTaskAction -Execute "wscript.exe" -Argument "`"$vbsPath`""
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).AddMinutes(5) -RepetitionInterval (New-TimeSpan -Hours 1)
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Description "Hourly quota-aware Trendshift.io hunter (silent)" -Force
Write-Host "Registered silent scheduled task: $taskName (via wscript.exe -> $vbsPath)"
