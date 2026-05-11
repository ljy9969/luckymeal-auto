' luckymeal-auto: scheduler를 콘솔 창 없이 1회 실행
' Windows Task Scheduler가 10분마다 호출 → node scheduler.js --once
Set sh = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")

scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
sh.CurrentDirectory = scriptDir

' 헤드리스 강제 — chromium 창도 안 뜨게 (세션 깨지면 false로 원복)
Set procEnv = sh.Environment("Process")
procEnv("SCHEDULER_HEADLESS") = "true"

' 0 = 창 숨김, False = 비동기(태스크 즉시 종료)
sh.Run """C:\Program Files\nodejs\node.exe"" scheduler.js --once", 0, False
