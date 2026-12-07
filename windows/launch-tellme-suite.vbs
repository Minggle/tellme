' TellMe Full Suite Hidden Launcher (Hub + Tray/Floating Widget + Notification Watcher)
' Used by TellMe-Setup.exe shortcuts and Windows Startup entry.

Option Explicit

Dim fso, shell, windowsDir, appDir, serverPath, trayExePath, trayPsPath, watcherPath
Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

windowsDir = fso.GetParentFolderName(WScript.ScriptFullName)
appDir = fso.GetParentFolderName(windowsDir)
shell.CurrentDirectory = appDir

serverPath  = appDir & "\src\server.mjs"
trayExePath = appDir & "\TellMe.exe"
trayPsPath  = windowsDir & "\TellMeTray.ps1"
watcherPath = windowsDir & "\win-notify-watcher.ps1"

Function QuoteArg(s)
  QuoteArg = """" & Replace(s, """", """""") & """"
End Function

' 1) Start TellMe Hub (Node.js >= 22) if not already running
If fso.FileExists(serverPath) Then
  On Error Resume Next
  Dim hubCheckCmd
  hubCheckCmd = "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -Command " & _
    """$up = $false; try { $c = New-Object Net.Sockets.TcpClient('127.0.0.1', 3789); $c.Close(); $up = $true } catch {}; if (-not $up) { Start-Process -WindowStyle Hidden -FilePath 'node' -ArgumentList '" & Replace(serverPath, "'", "''") & "' -WorkingDirectory '" & Replace(appDir, "'", "''") & "' }"""
  shell.Run hubCheckCmd, 0, False
  On Error GoTo 0
  WScript.Sleep 900
End If

' 2) Start Windows ChatGPT Notification Watcher (hidden)
If fso.FileExists(watcherPath) Then
  On Error Resume Next
  shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(watcherPath), 0, False
  On Error GoTo 0
End If

' 3) Start TellMe Tray & Desktop Floating Widget (prefer native TellMe.exe, fallback to TellMeTray.ps1)
If fso.FileExists(trayExePath) Then
  shell.Run QuoteArg(trayExePath), 1, False
ElseIf fso.FileExists(trayPsPath) Then
  shell.Run "powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File " & QuoteArg(trayPsPath), 0, False
End If
