# Design System: Citywalk-In-ChongQing（高质感风格化写实山城）

## 1. 视觉调性（Stylized Urban Realism）
- **核心美学**：高质感风格化写实风（参考《Watch Dogs 2》与现代明快都市建筑表现）——建筑体块轮廓硬朗清晰、材质粗糙度层级干净克制，剔除高频脏乱扫描噪点，在保持高帧率的同时凸显重庆 8D 立体高差、跨江索桥、崖壁吊脚楼与江雾天际线。
- **光影与大气**：暖白日光主照明搭配嘉陵江/长江冷青天光反射与远景高度指数雾（塑造山城空间纵深），预留黄昏暖金与夜景局部暖橙内透点缀。

## 2. 三维场景色彩语义（3D World Palette）
- **Mountain Sky Top / Horizon**：`#3B78B8` -> `#BFD8EC`（晴朗微雾山城天空梯度）
- **Atmospheric River Mist**：`#C9DCEB`（远景江雾消隐色，自然融合区块加载边界）
- **Two-Rivers Jade Water**：`#1F5E6B`（两江深碧水体基色，配合低频法线高光）
- **Bridge Cable Crimson**：`#C84332`（重庆跨江大桥标志性朱红桥塔点缀色）
- **Asphalt Viaduct / Cliff Concrete**：`#333942` / `#8C939E`（立体高架沥青路面与崖壁混凝土挡墙）
- **Diaojiaolou Warm Timber**：`#7A4E32` / `#F5B971`（吊脚楼深木构架与暖色窗格灯火）

## 3. 游戏 HUD 界面规范（Tactical Urban HUD）
- **半透明深石板底板**：`rgba(15, 23, 42, 0.76)` + `backdrop-filter: blur(12px)`，搭配 `1px solid rgba(248, 250, 252, 0.14)` 精密细边框。
- **排版层级**：
  - 界面文本：`'Plus Jakarta Sans', 'Noto Sans SC', 'PingFang SC', sans-serif`
  - 遥测数值（车速、海拔高程、坐标、FPS）：`'JetBrains Mono', Consolas, monospace`（开启 `tabular-nums` 防抖动）
- **语义强调色**：
  - 主状态强调（山城琥珀橙）：`#F59E0B`
  - 物理/WebGPU 正常态（翡翠绿）：`#10B981`
  - 驾驶高转速/制动警示（朱砂红）：`#EF4444`
- **反模式禁令**：
  - 严禁在 HUD 任意位置使用原生 Emoji 充当图标（统一使用简洁几何矢量 SVG）。
  - 严禁廉价紫粉霓虹渐变与重度外发光阴影。
