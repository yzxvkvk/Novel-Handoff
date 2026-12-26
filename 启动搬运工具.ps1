$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$url = 'http://127.0.0.1:8765'

try {
    $status = Invoke-RestMethod -Uri "$url/api/status" -TimeoutSec 2
    if ($status.mode -eq 'live') {
        Start-Process $url
        Write-Output "搬运窗口已经在运行：$url"
        exit 0
    }
    Write-Error '8765 端口仍被旧版演示服务占用，请先关闭旧演示窗口。'
    exit 1
} catch {
    if ($_.Exception.Message -like '*旧版演示服务*') { throw }
}

$node = (Get-Command node).Source
Start-Process -FilePath $node -ArgumentList @((Join-Path $root 'live-server.js')) -WorkingDirectory $root -WindowStyle Hidden
Start-Sleep -Seconds 2
try {
    $status = Invoke-RestMethod -Uri "$url/api/status" -TimeoutSec 3
    if ($status.mode -ne 'live') { throw '服务没有进入真实搬运模式' }
    Start-Process $url
    Write-Output "已启动：$url"
} catch {
    Write-Error "本地窗口启动失败：$($_.Exception.Message)"
}
