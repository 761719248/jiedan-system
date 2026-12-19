# 自动历史快照（防后悔）
# 由 Windows 计划任务每 30 分钟调用：有改动就存档一次并推送到 GitHub。
$ErrorActionPreference = 'Continue'
$repo = 'S:\工作表\接单流程系统\服务端版_交付_20261214'
$log  = Join-Path $repo 'tools\auto-history.log'

Set-Location -LiteralPath $repo

# 防止上一次还没跑完
$mutex = New-Object System.Threading.Mutex($false, 'Global\JiedanAutoHistory')
if (-not $mutex.WaitOne(0)) { exit 0 }

try {
    $dirty = git status --porcelain 2>$null
    if ($dirty) {
        $count = ($dirty | Measure-Object).Count
        git add -A 2>$null | Out-Null
        git commit -m ("自动快照 {0} （{1} 个文件有改动）" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $count) 2>$null | Out-Null
        # 推送失败不影响本地存档，下个周期会再推
        git push origin main --quiet 2>$null | Out-Null
        Add-Content -LiteralPath $log -Value ("{0}  已存档 {1} 个改动" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $count) -Encoding UTF8
    }
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
