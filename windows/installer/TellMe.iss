; TellMe All-in-One Windows Installer (Inno Setup 6)
; Bundles: TellMe.exe (Tray + Floating Pill) + Node.js Hub (src/) + Light Web/PWA UI (public/) + AI Adapters (adapters/) + Windows Watcher scripts.

#define MyAppName "TellMe"
#define MyAppVersion "1.0.0"
#define MyAppPublisher "Minggle"
#define MyAppURL "https://github.com/Minggle/tellme"
#define MyAppExeName "TellMe.exe"

[Setup]
AppId={{7F9B3A14-4C82-4B7E-9A51-8E6D2F3B9012}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppPublisher={#MyAppPublisher}
AppPublisherURL={#MyAppURL}
AppSupportURL={#MyAppURL}
DefaultDirName={autopf}\{#MyAppName}
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=dialog
OutputDir=..\..\dist
OutputBaseFilename=TellMe-Setup
SetupIconFile=..\TellMeApp\app.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
CloseApplications=yes
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "english"; MessagesFile: "compiler:Default.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式 (Create Desktop Shortcut)"; GroupDescription: "附加选项:"
Name: "autostart"; Description: "开机自动启动全部服务 (Hub + 悬浮条 + 通知监听)"; GroupDescription: "附加选项:"
Name: "installadapters"; Description: "自动安装本机 AI 工具适配器 (Claude / Antigravity / Codex，自动备份原配置)"; GroupDescription: "附加选项:"

[Files]
; Native .NET 8 single-file tray & floating widget client
Source: "..\TellMeApp\publish\TellMe.exe"; DestDir: "{app}"; Flags: ignoreversion
; Root metadata & docs
Source: "..\..\package.json"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\LICENSE"; DestDir: "{app}"; Flags: ignoreversion
Source: "..\..\README.md"; DestDir: "{app}"; Flags: ignoreversion
; Backend Hub & watchers
Source: "..\..\src\*"; DestDir: "{app}\src"; Flags: ignoreversion recursesubdirs createallsubdirs
; Light-theme Web / PWA dashboard
Source: "..\..\public\*"; DestDir: "{app}\public"; Flags: ignoreversion recursesubdirs createallsubdirs
; AI tool adapters & DSH plugin
Source: "..\..\adapters\*"; DestDir: "{app}\adapters"; Flags: ignoreversion recursesubdirs createallsubdirs
; Windows launchers, watcher & tray scripts
Source: "..\launch-tellme-suite.vbs"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\start-hidden.vbs"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\win-notify-watcher.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\TellMeTray.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\install-startup.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\uninstall-startup.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\TellMeApp\app.ico"; DestDir: "{app}\windows\TellMeApp"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "wscript.exe"; Parameters: "//B ""{app}\windows\launch-tellme-suite.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "wscript.exe"; Parameters: "//B ""{app}\windows\launch-tellme-suite.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Tasks: desktopicon
Name: "{userstartup}\TellMe"; Filename: "wscript.exe"; Parameters: "//B ""{app}\windows\launch-tellme-suite.vbs"""; WorkingDir: "{app}"; IconFilename: "{app}\{#MyAppExeName}"; Tasks: autostart

[Run]
Filename: "cmd.exe"; Parameters: "/c node ""{app}\adapters\install-adapters.mjs"""; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; Tasks: installadapters; StatusMsg: "正在配置本机 AI 工具适配器..."
Filename: "wscript.exe"; Parameters: "//B ""{app}\windows\launch-tellme-suite.vbs"""; WorkingDir: "{app}"; Description: "立即启动 TellMe (Hub 后端 + 桌面悬浮条 + 托盘)"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "powershell.exe"; Parameters: "-NoProfile -ExecutionPolicy Bypass -File ""{app}\windows\uninstall-startup.ps1"""; RunOnceId: "StopTellMeServices"; Flags: runhidden waituntilterminated
