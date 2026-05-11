# luckymeal-auto: Windows Task Scheduler 등록
# 10분 간격, 매일(월~일), 09:00~21:50 동안 실행
# 콘솔 창 없이 wscript.exe로 run-silent.vbs 호출

$ErrorActionPreference = 'Stop'

$taskName = 'LuckyMealAuto'
$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$vbsPath = Join-Path $scriptDir 'run-silent.vbs'

if (-not (Test-Path $vbsPath)) { Write-Error "run-silent.vbs 없음: $vbsPath"; exit 1 }

$existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
if ($existing) {
    Write-Host "기존 태스크 제거: $taskName"
    Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
}

$action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument "`"$vbsPath`"" -WorkingDirectory $scriptDir

# 매일 09:00 시작 → 10분마다 → 13시간 동안 (마지막 fire 21:50)
$trigger = New-ScheduledTaskTrigger -Daily -At '09:00'
$repTrigger = New-ScheduledTaskTrigger -Once -At '09:00' -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Hours 13)
$trigger.Repetition = $repTrigger.Repetition

$settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 8)

$principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description 'luckymeal-auto: 10분 간격 자동 예약 사이클 (매일 09:00~21:50)' | Out-Null

Write-Host ""
Write-Host "✓ 등록 완료: $taskName"
Write-Host "확인:    Get-ScheduledTask -TaskName $taskName | Get-ScheduledTaskInfo"
Write-Host "수동실행: Start-ScheduledTask -TaskName $taskName"
Write-Host "제거:    Unregister-ScheduledTask -TaskName $taskName -Confirm:`$false"
