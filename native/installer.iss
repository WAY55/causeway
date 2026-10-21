; Causeway 安装包脚本（Inno Setup 6）
; 编译：ISCC.exe /DMyAppVersion=1.0.0 native\installer.iss
; 或直接运行 native\package.ps1

#define MyAppName "Causeway"
#define MyAppExeName "Causeway.exe"
#define MyAppPublisher "Causeway"
#define MyAppId "{{6E2B7C41-9A3D-4F58-8C1E-2D4B6F8A0C93}"
#ifndef MyAppVersion
  #define MyAppVersion "1.0.0"
#endif

[Setup]
AppId={#MyAppId}
AppName={#MyAppName}
AppVersion={#MyAppVersion}
AppVerName={#MyAppName} {#MyAppVersion}
AppPublisher={#MyAppPublisher}
VersionInfoVersion={#MyAppVersion}
VersionInfoProductName={#MyAppName}
VersionInfoDescription={#MyAppName} 安装程序
DefaultDirName={localappdata}\Programs\Causeway
DefaultGroupName={#MyAppName}
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist\installer
OutputBaseFilename=Causeway-Setup-{#MyAppVersion}
SetupIconFile=assets\causeway.ico
UninstallDisplayIcon={app}\{#MyAppExeName}
UninstallDisplayName={#MyAppName}
WizardStyle=modern
Compression=lzma2/ultra64
SolidCompression=yes
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0
AppMutex=Local\causeway-single-instance
CloseApplications=yes
RestartApplications=no
AllowNoIcons=no
DisableWelcomePage=no
DisableReadyPage=no

[Languages]
Name: "cn"; MessagesFile: "compiler:Default.isl,assets\ChineseSimplified.isl"

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加任务："; Flags: unchecked
Name: "autostart"; Description: "登录时自动启动（便于 opencode 随时连接 MCP 服务）"; GroupDescription: "附加任务："; Flags: unchecked

[Files]
Source: "..\dist\Causeway\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"
Name: "{group}\卸载 {#MyAppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#MyAppName}"; Filename: "{app}\{#MyAppExeName}"; Tasks: desktopicon

[Registry]
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; \
    ValueName: "Causeway"; ValueData: """{app}\{#MyAppExeName}"""; \
    Flags: uninsdeletevalue; Tasks: autostart

[Run]
Filename: "{app}\{#MyAppExeName}"; Description: "立即运行 {#MyAppName}"; \
    Flags: nowait postinstall skipifsilent

[Code]
const
  DataDirName = 'ssh-mcp';  { 数据目录名保持不变，避免升级/重装后丢失主机与令牌 }

function ExistingDataDir(): String;
begin
  Result := ExpandConstant('{userappdata}\' + DataDirName);
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  DataDir: String;
begin
  if CurUninstallStep <> usPostUninstall then
    Exit;
  if UninstallSilent then
    Exit;
  DataDir := ExistingDataDir();
  if not DirExists(DataDir) then
    Exit;
  if MsgBox('是否同时删除配置与主机清单？' + #13#10 + #13#10 +
            DataDir + #13#10 + #13#10 +
            '选择“否”将保留该目录，重新安装后可继续使用原有主机与令牌。',
            mbConfirmation, MB_YESNO or MB_DEFBUTTON2) = IDYES then
    DelTree(DataDir, True, True, True);
end;
