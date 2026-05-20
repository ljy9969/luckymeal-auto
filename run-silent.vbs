' luckymeal-auto: scheduler를 콘솔 창 없이 1회 실행
' Windows Task Scheduler가 10분마다 호출 → node scheduler.js --once
' 첫 번째 인자: 계정 ID (A 또는 B). 생략 시 A (기본 계정).
'   예) wscript run-silent.vbs A
'       wscript run-silent.vbs B
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir

Set procEnv = sh.Environment("Process")
' 헤드리스 강제 — chromium 창도 안 뜨게 (세션 깨지면 false로 원복)
procEnv("SCHEDULER_HEADLESS") = "true"

' 계정 ID 주입 (인자 없으면 A 기본)
If WScript.Arguments.Count >= 1 Then
    procEnv("ACCOUNT_ID") = WScript.Arguments(0)
Else
    procEnv("ACCOUNT_ID") = "A"
End If

' 0 = 창 숨김, False = 비동기(태스크 즉시 종료)
sh.Run """C:\Program Files\nodejs\node.exe"" scheduler.js --once", 0, False
