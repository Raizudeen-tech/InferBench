[Setup]
AppId=RaizudeenTech.InferBench
AppName=InferBench
AppVersion={#Version}
DefaultDirName={localappdata}\Programs\InferBench
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
DisableProgramGroupPage=yes
OutputDir={#Dist}
OutputBaseFilename=inferbench-{#Version}-windows-x64-setup
UninstallDisplayIcon={app}\inferbench.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern

[Files]
Source: "{#Stage}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs

[Icons]
Name: "{userprograms}\InferBench"; Filename: "{app}\Start-InferBench.cmd"; WorkingDir: "{app}"; IconFilename: "{app}\inferbench.exe"
