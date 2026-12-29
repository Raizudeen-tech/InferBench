# Embedded installer. Runs only for an explicit service change approved via UAC.
$ErrorActionPreference = 'Stop'
$root = Join-Path ([Environment]::GetFolderPath('ProgramFiles')) 'InferBenchGateway'
$state = Join-Path $root 'state'
$marker = Join-Path $root 'enabled'
$ownerFile = Join-Path $root 'owner'
$exe = Join-Path $root 'inferbench.exe'
$name = 'InferBench Gateway'
$source = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($binary))
if (Test-Path -LiteralPath $ownerFile) {
    if ((Get-Content -LiteralPath $ownerFile -Raw).Trim() -ne $owner) { throw 'Different gateway owner' }
} elseif ($action -ne 'enable') { throw 'Gateway is not installed' }

$job = Get-ScheduledTask -TaskPath '\' -TaskName $name -ErrorAction SilentlyContinue
if ($job -and ($job.Actions.Count -ne 1 -or $job.Actions[0].Execute -ne $exe -or $job.Actions[0].Arguments -ne 'gateway managed')) {
    throw 'Unrelated task already exists'
}
if ($action -eq 'enable') {
    if ($job) { throw 'Task already exists' }
    if (!(Test-Path -LiteralPath $root)) { New-Item -ItemType Directory -Path $root | Out-Null }
    Set-Content -LiteralPath $ownerFile -Value $owner -Encoding ASCII
    if (!(Test-Path -LiteralPath $state)) { New-Item -ItemType Directory -Path $state | Out-Null }
    # The program and task are admin-owned. Only Local Service can write runtime
    # data. The initiating account may read it to reattach after a restart.
    $acl = Get-Acl -LiteralPath $state
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($entry in @('S-1-5-18:FullControl', 'S-1-5-32-544:FullControl', 'S-1-5-19:Modify', ($owner + ':ReadAndExecute'))) {
        $id, $rights = $entry.Split(':')
        $sid = [Security.Principal.SecurityIdentifier]::new($id)
        $rule = [Security.AccessControl.FileSystemAccessRule]::new($sid, $rights, 'ContainerInherit,ObjectInherit', 'None', 'Allow')
        $acl.SetAccessRule($rule)
    }
    Set-Acl -LiteralPath $state -AclObject $acl
    Copy-Item -LiteralPath $source -Destination $exe -Force
    if ((Get-FileHash -LiteralPath $exe -Algorithm SHA256).Hash -ne $hash) {
        Remove-Item -LiteralPath $exe
        throw 'Gateway binary changed'
    }
    $principal = New-ScheduledTaskPrincipal -UserId 'S-1-5-19' -LogonType ServiceAccount
    $run = New-ScheduledTaskAction -Execute $exe -Argument 'gateway managed' -WorkingDirectory $state
    $trigger = New-ScheduledTaskTrigger -AtStartup
    $settings = New-ScheduledTaskSettingsSet -ExecutionTimeLimit ([TimeSpan]::Zero) -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable -MultipleInstances IgnoreNew -RestartCount 5 -RestartInterval (New-TimeSpan -Minutes 1)
    Register-ScheduledTask -TaskName $name -TaskPath '\' -Action $run -Trigger $trigger -Settings $settings -Principal $principal -Description 'Run the local InferBench gateway at system boot.' | Out-Null
    Set-Content -LiteralPath $marker -Value 'startup' -Encoding ASCII
    $action = 'start'
}
if ($action -in 'stop','restart','disable' -and $job) {
    Stop-ScheduledTask -TaskName $name -TaskPath '\'
    for ($i=0; $i -lt 100; $i++) {
        if ((Get-ScheduledTask -TaskName $name -TaskPath '\').State -ne 'Running') { break }
        Start-Sleep -Milliseconds 100
    }
}
if ($action -eq 'disable') {
    if ($job) { Unregister-ScheduledTask -TaskName $name -TaskPath '\' -Confirm:$false }
    if (Test-Path -LiteralPath $exe) { Remove-Item -LiteralPath $exe }
    Remove-Item -LiteralPath $marker
} elseif ($action -in 'start','restart') {
    Start-ScheduledTask -TaskName $name -TaskPath '\'
}
