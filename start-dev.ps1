param(
    [switch]$NoBrowser
)

# 统一控制台 UTF-8 编码，避免中文输出与 Vite 日志乱码
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$Host.UI.RawUI.WindowTitle = "重庆3D城市 (Citywalk-In-ChongQing) - 一键热更新启动"
Set-Location -Path $PSScriptRoot

$DevPort = 5180
$LocalUrl = "http://localhost:$DevPort"

function Get-ListeningConnection {
    param([int]$Port)
    # 同时覆盖 IPv4 与 IPv6 监听地址，避免 Node/Vite 仅绑定 ::1 时漏检
    return Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
}

function Open-WebGpuBrowser {
    param([string]$Url)
    $chromeCandidates = @(
        "C:\Program Files\Google\Chrome\Application\chrome.exe",
        "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
        "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
    )
    foreach ($exe in $chromeCandidates) {
        if (Test-Path $exe) {
            Start-Process -FilePath $exe -ArgumentList $Url | Out-Null
            return
        }
    }
    Start-Process $Url | Out-Null
}

function Get-LanIPv4 {
    $ip = Get-NetIPAddress -AddressFamily IPv4 -ErrorAction SilentlyContinue |
        Where-Object { $_.IPAddress -notmatch '^(127\.|169\.254\.)' -and $_.PrefixOrigin -ne 'WellKnown' } |
        Select-Object -First 1
    if ($ip) { return $ip.IPAddress }
    return $null
}

Write-Host "========================================================" -ForegroundColor Cyan
Write-Host "   重庆 8D 立体山城开放世界 (Citywalk) - 一键热更新启动" -ForegroundColor Cyan
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host ""

# 校验依赖目录与渝中半岛核心三维区块资产状态
if (-not (Test-Path (Join-Path $PSScriptRoot "node_modules"))) {
    Write-Host "[!] 未检测到 node_modules，正在首次安装工程依赖..." -ForegroundColor Yellow
    npm install
    if ($LASTEXITCODE -ne 0) {
        Write-Host "[!] 依赖安装失败，请检查网络连接或 npm 镜像源配置。" -ForegroundColor Red
        Read-Host "按回车键退出..."
        exit 1
    }
}

$chunkDir = Join-Path $PSScriptRoot "apps\web-client\public\chunks"
$requiredAssets = @("yuzhong_0_0.glb", "yuzhong_0_0.meta.json", "yuzhong_0_0.radar.json", "yuzhong_0_0.transit.json")
$missingAssets = $requiredAssets | Where-Object { -not (Test-Path (Join-Path $chunkDir $_)) }
if ($missingAssets.Count -eq 0) {
    $glbKb = [math]::Round((Get-Item (Join-Path $chunkDir "yuzhong_0_0.glb")).Length / 1KB, 1)
    Write-Host "[OK] 渝中半岛 3D 区块、立体雷达与双轨交通资产已就绪 (GLB: $glbKb KB)" -ForegroundColor Green
} else {
    Write-Host "[!] 缺少区块资产文件: $($missingAssets -join ', ')" -ForegroundColor Yellow
}

# 检测 5180 端口是否已有在线实例：已运行时直接拉起浏览器观察，支持可选一键冷重启
$existingOwner = Get-ListeningConnection -Port $DevPort
if ($existingOwner) {
    $ownerPid = $existingOwner.OwningProcess
    Write-Host "[OK] 检测到 WebGPU 游戏开发服务已在线运行 (PID: $ownerPid, $LocalUrl)" -ForegroundColor Green
    if (-not $NoBrowser) {
        Write-Host "[*] 正在为您直接打开 WebGPU 浏览器画面..." -ForegroundColor Cyan
        Open-WebGpuBrowser -Url $LocalUrl
    }
    Write-Host ""
    $choice = Read-Host "输入 R 并回车可终止旧实例并重新启动；直接按回车退出本窗口"
    if ($choice -match '^[rR]$') {
        Write-Host "[*] 正在终止旧服务进程 (PID: $ownerPid)..." -ForegroundColor Yellow
        Stop-Process -Id $ownerPid -Force -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 600
    } else {
        exit 0
    }
}

$lanIp = Get-LanIPv4

Write-Host ""
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "[*] 引擎与热更新模式说明:" -ForegroundColor Cyan
Write-Host "    - 渲染与物理: Three.js WebGPU + Rapier3D SIMD + bitECS" -ForegroundColor White
Write-Host "    - 开发热替换: Vite 8 HMR (修改代码/HUD 保存后秒级热更新)" -ForegroundColor White
Write-Host "[*] 观察访问地址:" -ForegroundColor Cyan
Write-Host "    - 本机 WebGPU 直达:  $LocalUrl" -ForegroundColor Green
if ($lanIp) {
    Write-Host "    - 局域网多设备预览:  http://${lanIp}:$DevPort" -ForegroundColor Green
}
Write-Host "[*] 游戏内快捷观察键位:" -ForegroundColor Cyan
Write-Host "    - 1~5 地标巡礼 | T 乘轻轨穿楼/跨江 | F 上下车 | M 雷达缩放 | L 昼夜切换" -ForegroundColor White
Write-Host "--------------------------------------------------------" -ForegroundColor DarkGray
Write-Host "提示: 服务就绪后将自动打开 Chrome 画面；停止服务请按 Ctrl + C" -ForegroundColor Yellow
Write-Host "========================================================" -ForegroundColor Cyan
Write-Host ""

# 后台异步探针：等待 5180 端口进入监听态后自动拉起 Chrome 观察画面
if (-not $NoBrowser) {
    Start-Job -ScriptBlock {
        param($Port, $Url)
        for ($i = 0; $i -lt 40; $i++) {
            Start-Sleep -Milliseconds 350
            $conn = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1
            if ($conn) {
                $chromeCandidates = @(
                    "C:\Program Files\Google\Chrome\Application\chrome.exe",
                    "$env:LOCALAPPDATA\Google\Chrome\Application\chrome.exe",
                    "C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe"
                )
                foreach ($exe in $chromeCandidates) {
                    if (Test-Path $exe) {
                        Start-Process -FilePath $exe -ArgumentList $Url | Out-Null
                        return
                    }
                }
                Start-Process $Url | Out-Null
                return
            }
        }
    } -ArgumentList $DevPort, $LocalUrl | Out-Null
}

npm run dev

if ($LASTEXITCODE -ne 0) {
    Write-Host ""
    Write-Host "[!] 服务退出，退出码: $LASTEXITCODE" -ForegroundColor Red
    Read-Host "按回车键退出..."
}