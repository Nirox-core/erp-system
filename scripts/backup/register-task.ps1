# Runs the ERP backup every day. Run once in PowerShell, from the repository folder:
#   powershell -ExecutionPolicy Bypass -File scripts\backup\register-task.ps1
# Remove it again with:  Unregister-ScheduledTask -TaskName 'ERP daily backup'
$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path (Join-Path $PSScriptRoot '..\..')).Path
$node = (Get-Command node).Source
$script = Join-Path $repo 'scripts\backup\run.mjs'

# Tries every two hours and only works when the last good backup is over 20 hours old, so a closed laptop or a
# stopped Docker Desktop at one time of day does not cost a whole day.
$action = New-ScheduledTaskAction -Execute $node -Argument "`"$script`" --if-due" -WorkingDirectory $repo
$trigger = New-ScheduledTaskTrigger -Once -At (Get-Date).Date.AddHours(9) -RepetitionInterval (New-TimeSpan -Hours 2)
$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Hours 1)
Register-ScheduledTask -TaskName 'ERP daily backup' -Action $action -Trigger $trigger -Settings $settings -Force | Out-Null
Write-Host "Scheduled. A failed day leaves the file 'ERP BACKUP FAILED.txt' on your desktop."
