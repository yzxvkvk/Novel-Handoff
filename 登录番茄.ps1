$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$node = (Get-Command node).Source
Start-Process -FilePath $node -ArgumentList @((Join-Path $root 'login-fanqie.js')) -WorkingDirectory $root -WindowStyle Hidden
Write-Output '已打开番茄登录窗口。登录成功后窗口会自动关闭，并保存到工具自己的浏览器配置中。'
