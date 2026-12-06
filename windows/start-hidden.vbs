' TellMe Hidden Background Launcher (zero console window)
' Usage:
'   wscript.exe //B start-hidden.vbs hub
'   wscript.exe //B start-hidden.vbs tray
'   wscript.exe //B start-hidden.vbs watcher
'   wscript.exe //B start-hidden.vbs client
'   wscript.exe //B start-hidden.vbs all

Option Explicit

Dim fso, shell, windowsDir, repoDir, target
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

windowsDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoDir = fso.GetParentFolderName(windowsDir)
shell.CurrentDirectory = repoDir

target = "client"
If WScript.Arguments.Count >= 1 Then
  target = LCase(Trim(WScript.Arguments(0)))
End If

Function QuoteArg(s)
  QuoteArg = """" & Replace(s, """", """""") & """"
End Function

Sub LaunchHub()
  Dim cmd
  cmd = "node " & QuoteArg(repoDir & "\src\server.mjs")
  shell.Run cmd, 0, False
End Sub

Sub LaunchTray()
  Dim cmd
  cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(windowsDir & "\TellMeTray.ps1")
  shell.Run cmd, 0, False
End Sub

Sub LaunchWatcher()
  Dim cmd
  cmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(windowsDir & "\win-notify-watcher.ps1")
  shell.Run cmd, 0, False
End Sub

Select Case target
  Case "hub"
    LaunchHub
  Case "tray"
    LaunchTray
  Case "watcher"
    LaunchWatcher
  Case "client"
    LaunchTray
    LaunchWatcher
  Case "all"
    LaunchHub
    WScript.Sleep 800
    LaunchTray
    LaunchWatcher
  Case Else
    LaunchTray
End Select
