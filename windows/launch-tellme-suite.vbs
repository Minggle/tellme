' TellMe Full Suite Hidden Launcher (Hub + Tray/Floating Widget + Notification Watcher)
' Used by TellMe-Setup.exe shortcuts and Windows Startup entry.

Option Explicit

Dim fso, shell, windowsDir, appDir, serverPath, trayClientExePath, trayExePath, trayPsPath, watcherPath
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

windowsDir = fso.GetParentFolderName(WScript.ScriptFullName)
appDir = fso.GetParentFolderName(windowsDir)
shell.CurrentDirectory = appDir

serverPath        = appDir & "\src\server.mjs"
trayClientExePath = appDir & "\client\TellMe.exe"
trayExePath       = appDir & "\TellMe.exe"
trayPsPath        = windowsDir & "\TellMeTray.ps1"
watcherPath       = windowsDir & "\win-notify-watcher.ps1"

Function QuoteArg(s)
  QuoteArg = """" & Replace(s, """", """""") & """"
End Function

' 1) Start TellMe Hub (Node.js >= 22); if port 3789 is already listening, the new node process exits cleanly
If fso.FileExists(serverPath) Then
  On Error Resume Next
  shell.Run "node " & QuoteArg(serverPath), 0, False
  On Error GoTo 0
  WScript.Sleep 900
End If

' 2) Start Windows ChatGPT Notification Watcher (hidden)
If fso.FileExists(watcherPath) Then
  On Error Resume Next
  shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(watcherPath), 0, False
  On Error GoTo 0
End If

' 3) Start TellMe Tray & Desktop Floating Widget (prefer native client\TellMe.exe, fallback to legacy TellMe.exe / TellMeTray.ps1)
If fso.FileExists(trayClientExePath) Then
  shell.Run QuoteArg(trayClientExePath), 1, False
ElseIf fso.FileExists(trayExePath) Then
  shell.Run QuoteArg(trayExePath), 1, False
ElseIf fso.FileExists(trayPsPath) Then
  shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(trayPsPath), 0, False
End If
