# AI 侧边栏 诊断脚本：只读取信息，不修改任何设置（只会尝试结束 AI 侧边栏自己的进程，再从命令行启动它一次）。
# 运行完会在桌面生成 aisb-diag.txt，把这个文件发回来即可。
$ErrorActionPreference = 'Continue'
$out = Join-Path ([Environment]::GetFolderPath('Desktop')) 'aisb-diag.txt'
function W($t) { $t | Out-File -FilePath $out -Append -Encoding utf8 -Width 400 }
"=== AI 侧边栏 诊断 $(Get-Date -Format o) ===" | Out-File -FilePath $out -Encoding utf8

W "`n--- 系统 ---"
W (Get-CimInstance Win32_OperatingSystem | Select-Object Caption, Version, BuildNumber, OSArchitecture | Format-List | Out-String)
W (Get-CimInstance Win32_VideoController | Select-Object Name, DriverVersion | Format-List | Out-String)
try { W ("智能应用控制状态(0关 1开 2评估): " + (Get-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\CI\Policy' -ErrorAction Stop).VerifiedAndReputablePolicyState) } catch { W "智能应用控制状态: 读取失败" }
try { W ("杀毒软件: " + ((Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop).displayName -join ', ')) } catch { }

W "`n--- 安装位置 ---"
$candidates = @("$env:LOCALAPPDATA\Programs\ai-sidebar", "$env:LOCALAPPDATA\Programs\AI 侧边栏", "$env:ProgramFiles\ai-sidebar", "$env:ProgramFiles\AI 侧边栏")
# 安装时自己选过目录的，从卸载信息里找
Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*', 'HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*' -ErrorAction SilentlyContinue |
  Where-Object { $_.DisplayName -like '*侧边栏*' } | ForEach-Object { if ($_.InstallLocation) { $candidates += $_.InstallLocation.Trim('"') } }
$exe = $null
foreach ($d in $candidates) {
  if (Test-Path -LiteralPath $d) {
    W "找到目录: $d"
    $e = Get-ChildItem -LiteralPath $d -Filter *.exe | Where-Object { $_.Name -notlike 'Uninstall*' -and $_.Name -notlike 'elevate*' } | Select-Object -First 1
    if ($e) { $exe = $e.FullName; W "程序: $exe  版本: $($e.VersionInfo.ProductVersion)  修改时间: $($e.LastWriteTime)" }
  }
}
$shell = New-Object -ComObject WScript.Shell
Get-ChildItem -Path ([Environment]::GetFolderPath('Desktop')), "$env:PUBLIC\Desktop" -Filter '*.lnk' -ErrorAction SilentlyContinue | Where-Object { $_.Name -like '*侧边栏*' } | ForEach-Object {
  $t = $shell.CreateShortcut($_.FullName).TargetPath
  W "快捷方式 $($_.FullName) -> $t"
  if (-not $exe -and $t) { $exe = $t }
}

function Dump-Processes($title) {
  W "`n--- $title ---"
  $ps = Get-CimInstance Win32_Process | Where-Object { $_.ExecutablePath -like '*侧边栏*' -or $_.ExecutablePath -like '*ai-sidebar*' }
  if (-not $ps) { W "（没有 AI 侧边栏进程）"; return }
  foreach ($p in $ps) {
    $gp = Get-Process -Id $p.ProcessId -ErrorAction SilentlyContinue
    W ("PID {0}  父进程 {1}  启动于 {2}  会话 {3}  句柄 {4}  线程 {5}  响应 {6}" -f $p.ProcessId, $p.ParentProcessId, $p.CreationDate, $p.SessionId, $p.HandleCount, $p.ThreadCount, $(if ($gp) { $gp.Responding } else { '?' }))
    W ("    命令行: " + $p.CommandLine)
  }
}
Dump-Processes "当前进程"

$data = "$env:APPDATA\ai-sidebar"
if (-not (Test-Path -LiteralPath $data)) { $data = "$env:APPDATA\AI 侧边栏" }
W "`n--- 应用数据目录 $data ---"
if (Test-Path -LiteralPath $data) {
  W (Get-ChildItem -LiteralPath $data -Recurse -Depth 2 -ErrorAction SilentlyContinue | Select-Object FullName, Length, LastWriteTime | Format-Table -AutoSize | Out-String -Width 400)
  if (Test-Path -LiteralPath "$data\instance.json") { W ("instance.json: " + (Get-Content -LiteralPath "$data\instance.json" -Raw -Encoding utf8)) }
} else { W "不存在" }
W "`n--- main.log（启动前，最后 60 行） ---"
if (Test-Path -LiteralPath "$data\logs\main.log") { W (Get-Content -LiteralPath "$data\logs\main.log" -Tail 60 -Encoding utf8 | Out-String) } else { W "没有 main.log" }

if ($exe -and (Test-Path -LiteralPath $exe)) {
  W "`n--- 结束现有进程 ---"
  Get-Process | Where-Object { $_.Path -like '*侧边栏*' -or $_.Path -like '*ai-sidebar*' } | ForEach-Object {
    try { Stop-Process -Id $_.Id -Force -ErrorAction Stop; W "已结束 $($_.Id)" } catch { W "结束 $($_.Id) 失败: $($_.Exception.Message)" }
  }
  Start-Sleep 2
  Dump-Processes "结束后剩下的进程"

  W "`n--- 从命令行启动（带 Chromium 日志，等 20 秒） ---"
  $clog = Join-Path $env:TEMP 'aisb-chromium.log'
  Remove-Item $clog -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath $exe -ArgumentList '--enable-logging=file', "--log-file=$clog", '--v=1' -PassThru
  Start-Sleep 20
  W "已退出: $($p.HasExited)  退出码: $(if ($p.HasExited) { '0x{0:X}' -f $p.ExitCode } else { '仍在运行' })"
  Dump-Processes "启动后的进程"
  W "`n--- Chromium 日志（最后 150 行） ---"
  if (Test-Path $clog) { W (Get-Content $clog -Tail 150 | Out-String) } else { W "没有生成 Chromium 日志" }
  W "`n--- main.log（启动后，最后 30 行） ---"
  if (Test-Path -LiteralPath "$data\logs\main.log") { W (Get-Content -LiteralPath "$data\logs\main.log" -Tail 30 -Encoding utf8 | Out-String) } else { W "启动后仍没有 main.log" }
} else {
  W "没有找到程序文件，无法启动测试"
}

W "`n--- 崩溃记录 ---"
W (Get-ChildItem -LiteralPath "$data\Crashpad" -Recurse -ErrorAction SilentlyContinue | Select-Object FullName, Length, LastWriteTime | Format-Table -AutoSize | Out-String -Width 400)
try {
  W (Get-WinEvent -FilterHashtable @{LogName='Application'; StartTime=(Get-Date).AddHours(-6)} -MaxEvents 500 -ErrorAction Stop |
     Where-Object { $_.Message -match '侧边栏|ai-sidebar' } |
     Select-Object -First 15 TimeCreated, ProviderName, Id, Message | Format-List | Out-String -Width 400)
} catch { W "读取事件日志失败: $_" }

Write-Host "完成！诊断结果已保存到桌面：$out" -ForegroundColor Green
Read-Host "按回车键关闭"
