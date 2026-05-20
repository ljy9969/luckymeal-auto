# luckymeal-auto: Windows Task Scheduler 등록
# 현재 운영: LuckyMealAuto_A (레밍스/세련)
# 10분 간격, 매일(월~일), 09:00~21:50 동안 실행. 콘솔 창 없이 wscript.exe로 run-silent.vbs 호출.
# 멀티 계정 인프라는 코드에 남아있어 향후 계정 추가 시 register-task 의 Register-LuckymealTask 한 줄로 확장 가능.

$ErrorActionPreference = 'Stop'

$scriptDir = Split-Path -Parent $MyInvocation.MyCommand.Definition
$vbsPath = Join-Path $scriptDir 'run-silent.vbs'

if (-not (Test-Path $vbsPath)) { Write-Error "run-silent.vbs 없음: $vbsPath"; exit 1 }

# 기존 단일 태스크 제거 (이전 버전 호환)
$legacy = Get-ScheduledTask -TaskName 'LuckyMealAuto' -ErrorAction SilentlyContinue
if ($legacy) {
    Write-Host "레거시 태스크 제거: LuckyMealAuto"
    Unregister-ScheduledTask -TaskName 'LuckyMealAuto' -Confirm:$false
}

function Register-LuckymealTask {
    param([string]$AccountId, [string]$Description)

    $taskName = "LuckyMealAuto_$AccountId"

    $existing = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($existing) {
        Write-Host "기존 태스크 제거: $taskName"
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false
    }

    # wscript에 계정 ID 인자 전달 → run-silent.vbs가 ACCOUNT_ID env로 주입
    $action = New-ScheduledTaskAction -Execute 'C:\Windows\System32\wscript.exe' -Argument "`"$vbsPath`" $AccountId" -WorkingDirectory $scriptDir

    # 매일 09:00 시작 → 10분마다 → 13시간 동안 (마지막 fire 21:50)
    $trigger = New-ScheduledTaskTrigger -Daily -At '09:00'
    $repTrigger = New-ScheduledTaskTrigger -Once -At '09:00' -RepetitionInterval (New-TimeSpan -Minutes 10) -RepetitionDuration (New-TimeSpan -Hours 13)
    $trigger.Repetition = $repTrigger.Repetition

    $settings = New-ScheduledTaskSettingsSet -StartWhenAvailable -DontStopIfGoingOnBatteries -AllowStartIfOnBatteries -MultipleInstances IgnoreNew -ExecutionTimeLimit (New-TimeSpan -Minutes 8)

    $principal = New-ScheduledTaskPrincipal -UserId "$env:USERDOMAIN\$env:USERNAME" -LogonType Interactive -RunLevel Limited

    Register-ScheduledTask -TaskName $taskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal -Description $Description | Out-Null
    Write-Host "✓ 등록 완료: $taskName"
}

Register-LuckymealTask -AccountId 'A' -Description 'luckymeal-auto 계정 A (레밍스/세련) — 10분 간격, 매일 09:00~21:50'

# 2026-05-12: 계정 B 제거 (paybooc nProtect 자동화 우회 불가)
# 잔존 LuckyMealAuto_B 태스크가 있으면 정리
$legacyB = Get-ScheduledTask -TaskName 'LuckyMealAuto_B' -ErrorAction SilentlyContinue
if ($legacyB) { Unregister-ScheduledTask -TaskName 'LuckyMealAuto_B' -Confirm:$false }

Write-Host ""
Write-Host "확인:    Get-ScheduledTask -TaskName LuckyMealAuto_A | Get-ScheduledTaskInfo"
Write-Host "수동실행: Start-ScheduledTask -TaskName LuckyMealAuto_A"
Write-Host "제거:    Unregister-ScheduledTask -TaskName LuckyMealAuto_A -Confirm:`$false"
