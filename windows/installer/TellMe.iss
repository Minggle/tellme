; TellMe All-in-One Windows Installer (Inno Setup 6)
; Bundles: TellMe.exe (Tray + Floating Pill) + Node.js Hub (src/) + Light Web/PWA UI (public/) + AI Adapters (adapters/).

#define MyAppName "TellMe"
#define MyAppVersion "0.0.15"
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
UninstallDisplayIcon={app}\windows\TellMeApp\app.ico
ChangesAssociations=yes
UninstallDisplayName={#MyAppName}
Compression=lzma2/ultra64
SolidCompression=yes
WizardStyle=modern
CloseApplications=force
CloseApplicationsFilter=*.exe,*.dll
RestartApplications=no
ArchitecturesInstallIn64BitMode=x64compatible

[Languages]
Name: "chinesesimp"; MessagesFile: "compiler:Default.isl"

[Messages]
SetupAppTitle=安装 - {#MyAppName}
SetupWindowTitle=安装 - {#MyAppName} %1
UninstallAppTitle=卸载 - {#MyAppName}
UninstallAppFullTitle=卸载 {#MyAppName}
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=安装(&I)
ButtonOK=确定
ButtonCancel=取消
ButtonYes=是(&Y)
ButtonNo=否(&N)
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&R)...
ButtonWizardBrowse=浏览(&R)...
ButtonNewFolder=新建文件夹(&M)
ClickNext=点击「下一步」继续，或点击「取消」退出安装程序。
BeveledLabel=TellMe AI 会话监控与通知聚合中心
WelcomeLabel1=欢迎使用 [name] 安装向导
WelcomeLabel2=即将安装 [name/ver]（包含 Hub 后端、浅色 Web 看板、AI 工具适配器与桌面悬浮条）。%n%n如已安装旧版，安装程序将自动优雅关闭旧进程并平滑覆盖升级。
WizardSelectDir=选择安装位置
SelectDirDesc=您想将 [name] 安装在什么位置？
SelectDirLabel3=安装程序将把 [name] 安装到以下文件夹中。
SelectDirBrowseLabel=若要继续，请点击「下一步」。若要选择其他文件夹，请点击「浏览」。
DiskSpaceGBLabel=至少需要 [gb] GB 的可用磁盘空间。
DiskSpaceMBLabel=至少需要 [mb] MB 的可用磁盘空间。
WizardSelectTasks=选择附加任务
SelectTasksDesc=您希望执行哪些附加任务？
SelectTasksLabel2=请选择在安装 [name] 时要执行的附加任务，然后点击「下一步」：
WizardReady=准备安装
ReadyLabel1=安装程序已准备好将 [name] 安装到您的电脑中。
ReadyLabel2a=点击「安装」继续安装，或点击「上一步」查看或更改任何设置。
ReadyMemoDir=目标位置：
ReadyMemoTasks=附加任务：
WizardPreparing=正在准备安装
PreparingDesc=正在准备安装 [name]（自动关闭旧版运行中的进程）...
WizardInstalling=正在安装
InstallingLabel=请稍候，安装程序正在将 [name] 安装到您的电脑中...
StatusExtractFiles=正在解压文件...
StatusCreateIcons=正在创建快捷方式...
StatusRunProgram=正在完成安装配置...
FinishedHeadingLabel=[name] 安装完成
FinishedLabelNoIcons=安装程序已完成 [name] 的安装。
FinishedLabel=安装程序已完成 [name] 的安装。您可以勾选下方选项立即启动全部服务。
ClickFinish=点击「完成」退出安装向导。
ExitSetupTitle=退出安装程序
ExitSetupMessage=安装尚未完成。如果现在退出，程序将不会被安装。%n%n确定要退出安装程序吗？
ConfirmUninstall=确定要彻底卸载 %1 及其所有组件吗？%n（您在 ~/.tellme/ 中的配置与备份将被保留）
UninstallStatusLabel=请稍候，正在停止服务并卸载 %1...
UninstalledAll=%1 已成功从您的电脑中移除。
SelectInstallModeTitle=选择安装模式
SelectInstallModeLabel=请选择安装范围：
InstallModeCurrentUser=仅为我安装（推荐，无需管理员权限）(&M)
InstallModeAllUsers=为所有用户安装（需要管理员权限）(&A)

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加选项："
Name: "autostart"; Description: "开机自动启动 TellMe（Hub 后端 + 桌面悬浮条 + 托盘）"; GroupDescription: "附加选项："
Name: "installadapters"; Description: "自动安装本机 AI 工具适配器（Claude / Antigravity / Codex，自动备份原配置）"; GroupDescription: "附加选项："

[InstallDelete]
; Remove legacy root-level single-file TellMe.exe, old client runtime files, and legacy VBS startup shortcuts
Type: files; Name: "{app}\TellMe.exe"
Type: filesandordirs; Name: "{app}\client"
Type: files; Name: "{userstartup}\TellMe.lnk"
Type: files; Name: "{userstartup}\TellMe-Hub.lnk"
Type: files; Name: "{userstartup}\TellMe-Tray.lnk"
Type: files; Name: "{userstartup}\TellMe-NotifyWatcher.lnk"

[UninstallDelete]
Type: files; Name: "{userstartup}\TellMe.lnk"
Type: files; Name: "{userstartup}\TellMe-Hub.lnk"
Type: files; Name: "{userstartup}\TellMe-Tray.lnk"
Type: files; Name: "{userstartup}\TellMe-NotifyWatcher.lnk"

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "TellMe"; ValueData: """{app}\client\TellMe.exe"""; Tasks: autostart; Flags: uninsdeletevalue

[Files]
; Lightweight .NET Framework 4.8 tray & floating widget client (uses built-in Windows runtime, compressed by Inno Setup LZMA2)
Source: "..\TellMeApp\publish-installer\*"; DestDir: "{app}\client"; Flags: ignoreversion recursesubdirs createallsubdirs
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
; Windows helper scripts (kept for manual/CLI use; not invoked during install/uninstall)
Source: "..\launch-tellme-suite.vbs"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\start-hidden.vbs"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\win-notify-watcher.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\TellMeTray.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\install-startup.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\uninstall-startup.ps1"; DestDir: "{app}\windows"; Flags: ignoreversion
Source: "..\TellMeApp\app.ico"; DestDir: "{app}\windows\TellMeApp"; Flags: ignoreversion

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\client\TellMe.exe"; WorkingDir: "{app}"; IconFilename: "{app}\windows\TellMeApp\app.ico"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\client\TellMe.exe"; WorkingDir: "{app}"; IconFilename: "{app}\windows\TellMeApp\app.ico"; Tasks: desktopicon

[Run]
Filename: "{sys}\ie4uinit.exe"; Parameters: "-show"; Flags: runhidden nowait skipifdoesntexist
Filename: "{code:FindNodeExe}"; Parameters: """{app}\adapters\install-adapters.mjs"""; WorkingDir: "{app}"; Flags: runhidden waituntilterminated; Tasks: installadapters; Check: HasNodeExe; StatusMsg: "正在配置本机 AI 工具适配器..."
Filename: "{app}\client\TellMe.exe"; Parameters: "--restart-hub"; WorkingDir: "{app}"; Description: "立即启动 TellMe（Hub 后端 + 桌面悬浮条 + 托盘）"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{app}\client\TellMe.exe"; Parameters: "--uninstall-cleanup"; RunOnceId: "StopTellMeServices"; Flags: runhidden waituntilterminated skipifdoesntexist

[Code]
const
  EVENT_MODIFY_STATE = $0002;
  SYNCHRONIZE = $00100000;

function OpenEventW(dwDesiredAccess: Cardinal; bInheritHandle: BOOL; lpName: string): THandle;
  external 'OpenEventW@kernel32.dll stdcall';
function SetEvent(hEvent: THandle): BOOL;
  external 'SetEvent@kernel32.dll stdcall';
function OpenMutexW(dwDesiredAccess: Cardinal; bInheritHandle: BOOL; lpName: string): THandle;
  external 'OpenMutexW@kernel32.dll stdcall';
function CloseHandle(hObject: THandle): BOOL;
  external 'CloseHandle@kernel32.dll stdcall';

function FindNodeExe(Param: string): string;
var
  Candidate: string;
begin
  Result := '';
  if IsWin64 then
  begin
    Candidate := ExpandConstant('{commonpf64}\nodejs\node.exe');
    if FileExists(Candidate) then
    begin
      Result := Candidate;
      Exit;
    end;
  end;
  Candidate := ExpandConstant('{commonpf}\nodejs\node.exe');
  if FileExists(Candidate) then
  begin
    Result := Candidate;
    Exit;
  end;
  Candidate := ExpandConstant('{localappdata}\Programs\nodejs\node.exe');
  if FileExists(Candidate) then
  begin
    Result := Candidate;
    Exit;
  end;
  Candidate := FileSearch('node.exe', GetEnv('PATH'));
  if Candidate <> '' then
  begin
    Result := Candidate;
  end;
end;

function HasNodeExe: Boolean;
begin
  Result := FindNodeExe('') <> '';
end;

procedure NotifyTellMeGracefulShutdown;
var
  hEvent: THandle;
  hMutex: THandle;
  Tries: Integer;
begin
  hEvent := OpenEventW(EVENT_MODIFY_STATE, False, 'TellMeApp_Shutdown_Event');
  if hEvent <> 0 then
  begin
    SetEvent(hEvent);
    CloseHandle(hEvent);
    for Tries := 1 to 30 do
    begin
      hMutex := OpenMutexW(SYNCHRONIZE, False, 'TellMeApp_SingleInstance_Mutex');
      if hMutex = 0 then
        Break;
      CloseHandle(hMutex);
      Sleep(100);
    end;
  end;
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  NotifyTellMeGracefulShutdown;
  Result := '';
end;
