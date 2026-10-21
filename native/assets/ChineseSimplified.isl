; SSH MCP 管理器 安装包简体中文消息覆盖（部分）
; 与 Inno Setup 自带 Default.isl 叠加使用：未覆盖的消息保持英文
; 注意：不要给原本没有句号的 %1 语句补句号，Inno 会自动追加

[LangOptions]
LanguageName=简体中文
LanguageID=$0804
LanguageCodePage=936
DialogFontName=Microsoft YaHei UI
DialogFontSize=9

[Messages]
; *** 标题
SetupAppTitle=安装程序
SetupWindowTitle=安装 - %1
UninstallAppTitle=卸载
UninstallAppFullTitle=%1卸载
InformationTitle=提示
ConfirmTitle=确认
ErrorTitle=错误

; *** 通用按钮
ButtonBack=< 上一步(&B)
ButtonNext=下一步(&N) >
ButtonInstall=安装(&I)
ButtonOK=确定
ButtonCancel=取消
ButtonYes=是(&Y)
ButtonNo=否(&N)
ButtonFinish=完成(&F)
ButtonBrowse=浏览(&B)...
ButtonWizardBrowse=浏(&R)览...
ButtonNewFolder=新建文件夹(&M)
ClickNext=点击“下一步”继续，或点击“取消”退出安装。

; *** 启动检查
SetupAppRunningError=安装程序检测到%1正在运行。%n%n请先关闭它的所有窗口，然后点击“确定”继续，或点击“取消”退出。
UninstallAppRunningError=卸载程序检测到%1正在运行。%n%n请先关闭它的所有窗口，然后点击“确定”继续，或点击“取消”退出。
WindowsVersionNotSupported=本程序不支持当前版本的操作系统。
WinVersionTooLowError=本程序要求 %1 %2 或更高版本。

; *** 欢迎页
WelcomeLabel1=欢迎使用[name]安装向导
WelcomeLabel2=安装程序将在您的计算机上安装[name/ver]。%n%n建议在继续之前关闭其他应用程序。

; *** 目录选择
WizardSelectDir=选择安装位置
SelectDirDesc=请选择程序的安装位置。
SelectDirLabel3=安装程序将把[name]安装到以下文件夹。
SelectDirBrowseLabel=点击“下一步”继续；如需更换文件夹，请点击“浏览”。
DiskSpaceMBLabel=至少需要 [mb] MB 的可用磁盘空间。
DirExistsTitle=文件夹已存在
DirExists=文件夹：%n%n%1%n%n已经存在。是否仍要安装到该文件夹？
DirDoesntExistTitle=文件夹不存在
DirDoesntExist=文件夹：%n%n%1%n%n不存在。是否创建该文件夹？

; *** 附加任务
WizardSelectTasks=选择附加任务
SelectTasksDesc=需要执行哪些附加任务？
SelectTasksLabel2=请选择安装[name]时要执行的附加任务，然后点击“下一步”。

; *** 准备安装
WizardReady=准备安装
ReadyLabel1=安装程序已准备好在您的计算机上安装[name]。
ReadyLabel2a=点击“安装”开始安装；如需检查或更改设置，请点击“上一步”。
ReadyLabel2b=点击“安装”开始安装。
ReadyMemoDir=安装位置：
ReadyMemoGroup=开始菜单文件夹：
ReadyMemoTasks=附加任务：

; *** 安装中
WizardInstalling=正在安装
InstallingLabel=正在安装[name]，请稍候。
StatusClosingApplications=正在关闭应用程序...
StatusCreateDirs=正在创建目录...
StatusExtractFiles=正在解压文件...
StatusCreateIcons=正在创建快捷方式...
StatusCreateRegistryEntries=正在写入注册表...
StatusSavingUninstall=正在保存卸载信息...
StatusRunProgram=正在完成安装...
StatusRollback=正在回滚更改...
CannotContinue=安装无法继续，请点击“取消”退出。
PrepareToInstallNeedsRestart=安装程序需要重启计算机。重启后请重新运行安装程序以完成[name]的安装。%n%n是否立即重启？

; *** 完成
FinishedHeadingLabel=正在完成[name]安装向导
FinishedLabel=已在您的计算机上完成[name]的安装，可通过开始菜单中的快捷方式启动程序。
FinishedLabelNoIcons=已在您的计算机上完成[name]的安装。
ClickFinish=点击“完成”退出安装程序。
RunEntryExec=运行 %1
RunEntryShellExec=查看 %1

; *** 卸载
ConfirmUninstall=确定要从您的计算机上移除%1及其所有组件吗？
UninstallStatusLabel=正在从您的计算机上移除%1，请稍候。
UninstalledAll=%1已成功从您的计算机上移除。
UninstalledMost=%1已卸载完成。%n%n部分文件需要手动删除。
UninstalledAndNeedsRestart=要完成%1的卸载，必须重启计算机。%n%n是否立即重启？
UninstallNotFound=文件“%1”不存在，无法卸载。
UninstallOpenError=无法打开文件“%1”，无法卸载。
UninstallDataCorrupted=文件“%1”已损坏，无法卸载。
UninstallUnsupportedVer=卸载记录文件“%1”的格式不被当前版本的卸载程序识别，无法卸载。
UninstallUnknownEntry=卸载记录中出现未知条目（%1）。
UninstallOnlyOnWin64=只能在 64 位 Windows 上卸载本程序。
OnlyAdminCanUninstall=只有管理员用户可以卸载本程序。
WizardUninstalling=卸载状态
StatusUninstalling=正在卸载%1...
ConfirmDeleteSharedFileTitle=删除共享文件？
ConfirmDeleteSharedFile2=系统显示以下共享文件已不再被任何程序使用。是否由卸载程序删除该共享文件？%n%n如果仍有程序在使用该文件，删除后这些程序可能无法正常工作。如果不确定，请选择“否”；保留该文件不会造成任何影响。
SharedFileNameLabel=文件名：
SharedFileLocationLabel=位置：
ShutdownBlockReasonInstallingApp=正在安装%1。
ShutdownBlockReasonUninstallingApp=正在卸载%1。

; *** 退出与异常
ExitSetupTitle=退出安装
ExitSetupMessage=安装尚未完成。如果现在退出，程序将不会被安装。%n%n您可以稍后重新运行安装程序完成安装。%n%n确定退出安装？
SetupAlreadyRunning=安装程序已在运行。
SetupAborted=安装未完成。%n%n请修正问题后重新运行安装程序。

