; Sansan 标准 Windows 安装器（Inno Setup 6）
; 由 scripts/build-installer.mjs 调用 ISCC 编译，通常不需要手工运行。
;
; 设计要点：
; - per-user 安装（PrivilegesRequired=lowest），默认 %LOCALAPPDATA%\Programs\Sansan，免管理员。
; - 程序目录只读：所有可变数据在 %APPDATA%\Sansan；升级只替换程序目录，卸载默认保留数据。
; - bin 目录加入用户 PATH；可选开机自启（只启动托盘/后台，不弹窗）。
; - 卸载前先停后台服务（daemon），避免占用文件；卸载后移除 PATH 段与自启项。

#ifndef AppVersion
  #define AppVersion "0.7.0"
#endif
#ifndef StageDir
  #define StageDir "..\..\release\stage\Sansan-win32-x64"
#endif
#ifndef OutputDir
  #define OutputDir "..\..\release\installer"
#endif
#ifndef IconFile
  #define IconFile "..\..\assets\icon.ico"
#endif

#define AppName "Sansan"
#define AppExeName "Sansan.exe"
#define AppPublisher "SansanCodeAgent Contributors"
#define AppId "{{9F1C7A4E-2B7D-4E90-9A31-6C5D8E0F2A47}"

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#AppVersion}
AppVerName={#AppName} {#AppVersion}
AppPublisher={#AppPublisher}
DefaultDirName={localappdata}\Programs\Sansan
DefaultGroupName={#AppName}
DisableProgramGroupPage=yes
AllowNoIcons=yes
LicenseFile={#StageDir}\LICENSE
OutputDir={#OutputDir}
OutputBaseFilename=Sansan-Setup-{#AppVersion}
SetupIconFile={#IconFile}
UninstallDisplayIcon={app}\{#AppExeName}
UninstallDisplayName={#AppName} {#AppVersion}
Compression=lzma2/normal
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=lowest
PrivilegesRequiredOverridesAllowed=
MinVersion=10.0
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
CloseApplications=yes
RestartApplications=no
UsePreviousAppDir=yes
UsePreviousTasks=yes
SetupLogging=yes
VersionInfoVersion={#AppVersion}
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} 安装程序
VersionInfoCompany={#AppPublisher}

[Languages]
; Inno 6 官方未附带简体中文 .isl，这里沿用英文语言文件并在 [Messages] 中覆盖常用文案。

[Tasks]
Name: "desktopicon"; Description: "创建桌面快捷方式"; GroupDescription: "附加快捷方式："
Name: "autostart"; Description: "开机自动启动（只在托盘/后台运行，不弹窗）"; GroupDescription: "启动选项："; Flags: unchecked

[Files]
Source: "{#StageDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\{#AppName}"; Filename: "{app}\{#AppExeName}"
Name: "{group}\Sansan 命令行"; Filename: "{app}\bin\sansan.cmd"
Name: "{group}\卸载 {#AppName}"; Filename: "{uninstallexe}"
Name: "{autodesktop}\{#AppName}"; Filename: "{app}\{#AppExeName}"; Tasks: desktopicon

[Registry]
; 开机自启：与界面设置开关读写同一个值（HKCU Run 值名 Sansan），卸载时由 [Code] 删除。
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: string; ValueName: "Sansan"; ValueData: """{app}\{#AppExeName}"" --autostart"; Tasks: autostart
; PATH：把 {app}\bin 追加到用户 PATH（已有则跳过），卸载时由 [Code] 精确移除。
Root: HKCU; Subkey: "Environment"; ValueType: expandsz; ValueName: "Path"; ValueData: "{olddata};{app}\bin"; Check: NeedsAddPath(ExpandConstant('{app}\bin'))

[Run]
Filename: "{app}\{#AppExeName}"; Description: "启动 Sansan"; Flags: nowait postinstall skipifsilent

[Messages]
SetupAppTitle=安装程序
SetupWindowTitle=安装 - %1
UninstallAppTitle=卸载
UninstallAppFullTitle=卸载 %1
InformationTitle=信息
ConfirmTitle=确认
ErrorTitle=错误
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=安装(&I)
ButtonOK=确定
ButtonCancel=取消
ButtonYes=是(&Y)
ButtonNo=否(&N)
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&B)...
ButtonWizardBrowse=浏览(&R)...
ButtonNewFolder=新建文件夹(&M)
ClickNext=点击「下一步」继续，或「取消」退出安装。
WelcomeLabel1=欢迎使用 [name] 安装向导
WelcomeLabel2=这将在你的计算机上安装 [name/ver]。%n%n继续前建议关闭其它正在运行的程序。
WizardLicense=许可协议
LicenseLabel=继续前请阅读以下重要信息。
LicenseLabel3=请阅读以下许可协议。必须接受协议条款才能继续安装。
LicenseAccepted=我接受协议(&A)
LicenseNotAccepted=我不接受协议(&D)
WizardSelectDir=选择安装位置
SelectDirDesc=[name] 应安装到哪里？
SelectDirLabel3=安装程序将把 [name] 安装到以下文件夹。
SelectDirBrowseLabel=点击「下一步」继续；如需更换文件夹，点击「浏览」。
DiskSpaceGBLabel=至少需要 [gb] GB 可用磁盘空间。
DiskSpaceMBLabel=至少需要 [mb] MB 可用磁盘空间。
DirExistsTitle=文件夹已存在
DirExists=文件夹：%n%n%1%n%n已存在。仍要安装到该文件夹吗？
WizardSelectTasks=选择附加任务
SelectTasksDesc=需要执行哪些附加任务？
SelectTasksLabel2=选择安装 [name] 时要执行的附加任务，然后点击「下一步」。
WizardReady=准备安装
ReadyLabel1=安装程序已准备好，将在你的计算机上安装 [name]。
ReadyLabel2a=点击「安装」开始，或「上一步」检查、修改设置。
ReadyLabel2b=点击「安装」开始。
ReadyMemoDir=目标位置：
ReadyMemoGroup=开始菜单文件夹：
ReadyMemoTasks=附加任务：
WizardPreparing=准备安装
PreparingDesc=正在准备将 [name] 安装到你的计算机。
WizardInstalling=正在安装
InstallingLabel=正在安装 [name]，请稍候。
FinishedHeadingLabel=[name] 安装完成
FinishedLabelNoIcons=[name] 已安装到你的计算机。
FinishedLabel=[name] 已安装到你的计算机，可从已创建的快捷方式启动。
ClickFinish=点击「完成」退出安装程序。
RunEntryExec=运行 %1
RunEntryShellExec=查看 %1
ConfirmUninstall=确定要完全卸载 %1 及其全部组件吗？
UninstallStatusLabel=正在从你的计算机移除 %1，请稍候。
UninstalledAll=%1 已成功从你的计算机移除。
UninstalledMost=%1 卸载完成。%n%n部分元素未能移除，可手动删除。
StatusUninstalling=正在卸载 %1...
WizardUninstalling=卸载状态
ExitSetupTitle=退出安装
ExitSetupMessage=安装尚未完成。现在退出将不会安装该程序。%n%n确定退出吗？
SetupAppRunningError=安装程序检测到 %1 正在运行。%n%n请先关闭它的所有实例，然后点击「确定」继续，或「取消」退出。
UninstallAppRunningError=卸载程序检测到 %1 正在运行。%n%n请先关闭它的所有实例，然后点击「确定」继续，或「取消」退出。
StatusClosingApplications=正在关闭应用程序...
StatusCreateDirs=正在创建目录...
StatusExtractFiles=正在解压文件...
StatusCreateIcons=正在创建快捷方式...
StatusCreateRegistryEntries=正在写入注册表...
StatusSavingUninstall=正在保存卸载信息...
StatusRunProgram=正在完成安装...
PrivilegesRequiredOverrideTitle=选择安装模式
PrivilegesRequiredOverrideInstruction=选择安装模式
PrivilegesRequiredOverrideText1=%1 可为所有用户安装（需要管理员权限），或仅为当前用户安装。
PrivilegesRequiredOverrideText2=%1 可仅为当前用户安装，或为所有用户安装（需要管理员权限）。
PrivilegesRequiredOverrideAllUsers=为所有用户安装(&A)
PrivilegesRequiredOverrideAllUsersRecommended=为所有用户安装(&A)（推荐）
PrivilegesRequiredOverrideCurrentUser=仅为当前用户安装(&M)
PrivilegesRequiredOverrideCurrentUserRecommended=仅为当前用户安装(&M)（推荐）

[Code]
const
  EnvironmentKey = 'Environment';
  RunKey = 'Software\Microsoft\Windows\CurrentVersion\Run';
  RunValue = 'Sansan';

function SendMessageTimeout(hWnd: Longint; Msg: Longint; wParam: Longint; lParam: String; fuFlags: Longint; uTimeout: Longint; var lpdwResult: Longint): Longint;
  external 'SendMessageTimeoutW@user32.dll stdcall';

procedure BroadcastEnvironmentChange();
var
  Res: Longint;
begin
  SendMessageTimeout($FFFF, $1A, 0, 'Environment', 2, 3000, Res);
end;

function NeedsAddPath(Param: string): Boolean;
var
  PathValue: string;
  Needle: string;
begin
  Needle := Uppercase(Param);
  if not RegQueryStringValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path', PathValue) then
  begin
    Result := True;
    exit;
  end;
  Result := Pos(';' + Needle + ';', ';' + Uppercase(PathValue) + ';') = 0;
end;

function RemovePathSegment(const PathValue, Dir: string): string;
var
  Rest, Part, Acc: string;
  P: Integer;
  Target: string;
begin
  Target := Uppercase(Dir);
  Acc := '';
  Rest := PathValue;
  while Rest <> '' do
  begin
    P := Pos(';', Rest);
    if P > 0 then
    begin
      Part := Copy(Rest, 1, P - 1);
      Rest := Copy(Rest, P + 1, Length(Rest));
    end
    else
    begin
      Part := Rest;
      Rest := '';
    end;
    if Uppercase(Trim(Part)) <> Target then
    begin
      if Acc <> '' then Acc := Acc + ';';
      Acc := Acc + Part;
    end;
  end;
  Result := Acc;
end;

function StopRunningSansan(): Boolean;
var
  ResultCode: Integer;
  CliPath: string;
begin
  Result := True;
  CliPath := ExpandConstant('{app}\bin\sansan.cmd');
  if not FileExists(CliPath) then exit;
  Exec(ExpandConstant('{cmd}'), '/d /c ""' + CliPath + '" stop >nul 2>&1"', '', SW_HIDE, ewWaitUntilTerminated, ResultCode);
end;

function PrepareToInstall(var NeedsRestart: Boolean): String;
begin
  Result := '';
  StopRunningSansan();
end;

procedure CurUninstallStepChanged(CurUninstallStep: TUninstallStep);
var
  PathValue: string;
  NewValue: string;
  DataDir: string;
begin
  if CurUninstallStep = usUninstall then
  begin
    StopRunningSansan();
  end;
  if CurUninstallStep = usPostUninstall then
  begin
    if RegQueryStringValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path', PathValue) then
    begin
      NewValue := RemovePathSegment(PathValue, ExpandConstant('{app}\bin'));
      if NewValue <> PathValue then
      begin
        if Pos('%', NewValue) > 0 then
          RegWriteExpandStringValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path', NewValue)
        else
          RegWriteStringValue(HKEY_CURRENT_USER, EnvironmentKey, 'Path', NewValue);
        BroadcastEnvironmentChange();
      end;
    end;
    RegDeleteValue(HKEY_CURRENT_USER, RunKey, RunValue);
    if not UninstallSilent() then
    begin
      DataDir := ExpandConstant('{userappdata}\Sansan');
      if DirExists(DataDir) then
      begin
        if MsgBox('是否保留用户数据（项目配置、协作账本、使用记录）？' + #13#10 + DataDir + #13#10 + '选择「是」保留（推荐），选择「否」删除。', mbConfirmation, MB_YESNO) = IDNO then
          DelTree(DataDir, True, True, True);
      end;
    end;
  end;
end;

function NextButtonClick(CurPageID: Integer): Boolean;
var
  Target: string;
begin
  Result := True;
  if CurPageID = wpSelectDir then
  begin
    Target := ExpandConstant('{app}');
    // 程序内含 172 字符的深层相对路径：安装根目录超过约 88 字符时部分文件会因 MAX_PATH 装不进去。
    if Length(Target) > 80 then
    begin
      if MsgBox('安装路径较长（' + IntToStr(Length(Target)) + ' 个字符）。' + #13#10 +
        '程序内含很深的目录，路径过长时部分文件可能无法安装。' + #13#10 + #13#10 +
        '仍要继续吗？', mbConfirmation, MB_YESNO) = IDNO then
        Result := False;
    end;
  end;
end;
