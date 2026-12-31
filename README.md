# Citywalk-In-ChongQing

面向 WebGPU 网页端先行、具备 GTA 级第三人称角色漫游与物理驾驶体验的 **中国重庆市（8D 立体山城）高质感风格化写实开放世界游戏**。

## 架构定位与核心技术栈

项目采用 **Loopback 本地仿真 / 远端权威同步解耦架构**，确保网页端单机先行阶段即具备流畅的立体山城物理交互，并可零渲染层重构无缝接入 Rust 权威游戏服务端：

| 层级 | 技术栈选型 | 核心职责 |
| :--- | :--- | :--- |
| 三维渲染内核 | **Three.js**（`WebGPURenderer` + TSL 着色器，兼容回退 WebGL2） | 风格化写实山城光照、两江水体、高度江雾、`BatchedMesh` / `InstancedMesh` 大规模建筑合批 |
| 物理仿真引擎 | **`@dimforge/rapier3d-compat`**（Rust SIMD WebAssembly） | 立体坡道/跨江大桥网格碰撞、山城梯坎角色攀爬控制、四轮悬挂物理车辆与手刹漂移 |
| 空间加速与寻路 | **`three-mesh-bvh`** + **`@recast-navigation/*`** | 微秒级第三人称弹簧臂相机防穿模射线检测、多层重叠高架三维立体 NavMesh 寻路 |
| 实体数据驱动 | **`bitecs`** + 纯 TypeScript 引擎内核 | 步行 ⇄ 载具驾驶无缝切换状态机，与 Vue 响应式代理彻底物理隔离，保障 60/120 FPS |
| 资产压缩流水线 | **Blender 5.1** + **`@gltf-transform/*`** + **`meshoptimizer`** + **KTX2** | `Vis_*` 视觉模型与 `Col_*` 低面碰撞体分离导出、256m 区块切分、Meshopt 快速流式解码 |
| 界面与共享协议 | **Vue 3.5** + **Vite 8** + **TypeScript** + **`flatbuffers`** | 高质感战术山城 HUD（海拔高程、车速、渲染后端遥测）、前后端紧凑二进制状态快照协议 |
| 权威游戏服务端 | **Rust**（Phase 4：`tokio` + `axum` + `bevy_ecs` + `rapier3d` + `wtransport`） | 零 GC 停顿 30Hz 同构物理权威裁决、WebTransport (QUIC) 无队头阻塞同步与三维空间 AOI |

## 仓库目录结构

```text
Citywalk-In-ChongQing/
├── apps/
│   └── web-client/                 # Web 游戏客户端（Vite 8 + TS + Vue 3.5 + Three.js WebGPU）
│       └── src/
│           ├── engine/             # 纯 TS 3D 引擎内核（渲染、Rapier 物理、BVH 相机、雷达、轻轨车流）
│           │   ├── entities/       # 骨骼动画主角(character/)与真实聚光灯越野车(vehicle/)实体包
│           │   └── world/          # 光学天空与Bloom(atmosphere/)、全城程序化PBR与标线(materials/)
│           ├── game/               # 输入采集、步行/驾驶状态切换与本地仿真回环控制器
│           ├── ui/                 # 极简电影化 HUD、自动淡出片区字幕与 [Tab] 山城战术导览面板
│           └── styles/             # 风格化写实山城 UI 设计令牌
├── packages/
│   └── protocol/                   # 前后端共享紧凑二进制同步协议（@chongqing/protocol）
├── tools/
│   └── asset-pipeline/             # GLB 区块去重焊接与 Meshopt 几何压缩 CLI
├── blender/
│   └── scripts/                    # Blender 5.1 地形地标精雕、角色骨骼烘焙(character/)与越野车建模(vehicle/)模块
└── server/                         # Rust 同构物理权威游戏服务端规约（Phase 4）
```

## 快速启动

### 环境要求

- Node.js `>= 22.0.0`
- npm `>= 10.0.0`
- 推荐使用支持 **WebGPU** 的现代浏览器（Chrome / Edge `121+`；不支持时自动回退至 WebGL2）

### 本地开发与验证

```bash
# 安装全仓依赖
npm install

# 启动本地 WebGPU 游戏开发服务器（默认 http://localhost:5180）
npm run dev

# Windows 一键启动并自动拉起 Chrome WebGPU 观察视窗（同桌面「重庆3D城市一键启动」快捷方式）
.\start-dev.ps1

# TypeScript 严格类型检查（含零未使用变量门禁）
npm run typecheck

# ESLint 代码静态检查（零警告门禁）
npm run lint

# 生产构建
npm run build

# 优化压缩 Blender 导出的城市区块 GLB
npm run asset:optimize -- ./blender/raw-exports/yuzhong_0_0_raw.glb ./apps/web-client/public/chunks/yuzhong_0_0.glb

# 重新拉取并预处理重庆渝中半岛真实 DEM 高程与 OSM 路网数据
npm run gis:fetch
npm run gis:preprocess
```

GIS 预处理会在地形整平后恢复已验收的嘉陵江滨江路单向宽度、李子坝入桥口节点和来福士裙房雷达轮廓。道路或信义街精调契约发生变化时会显式报错，避免重新拉取 OSM 后静默覆盖手调数据。

### 渝中半岛重烘

准备好 GIS 缓存后，在仓库根目录执行以下命令。若 Blender 未加入 PATH，请将 `blender` 换成本机可执行文件路径。

```bash
blender --background --factory-startup --python-exit-code 1 --python blender/scripts/build_yuzhong_peninsula.py
```

脚本会重建场景和原始 GLB，首次导出时生成 `yuzhong_0_0.meta.json`。

街区、固定观景点及沧白路人车落点在 [build_web_chunk_meta](blender/scripts/peninsula/scene_and_materials.py) 中维护。已有元数据与生成结果相同时保留原文件，有差异时脚本会在清场前报出字段并停止。核对手调值和 GIS 输入后，若确认采用生成结果，在命令末尾追加 `-- --overwrite-meta`。

## 默认操控键位（渝中半岛真实高差与精雕核心地标）

- **点击画面**：锁定鼠标指针开启自由环视第三人称相机（`ESC` 释放鼠标）
- **步行漫游模式**：`W / A / S / D` 移动，`Shift` 冲刺，空白键 `Space` 跳跃（驱动骨骼主角 `Idle` / `Walk` / `Run` / `Jump` 四态 `AnimationMixer` 平滑过渡，自动适应山城斜坡与梯坎台阶）
- **切换驾驶 / 下车**：靠近载具（5.5 米内 HUD 提示亮起）按 **`F`** 键无缝上车驾驶；停车或行驶中按 **`F`** 下车
- **载具驾驶与真实车灯光影**：`W / S` 油门与倒车制动，`A / D` 转向，空白键 `Space` 后轮手刹甩尾（制动或拉手刹时贯穿式尾灯、高位刹车灯与车尾红光点光源实时高亮）；按 **`H`** 键（或点击右上角 `远光开启 [H]`）独立开关车头双聚光远光灯与暮色江雾光束，夜间真实照亮山城坡道与前方 AI 车辆
- **山城战术导览与系统菜单**：按 **`Tab`** 键（或点击右上角 `导览 [Tab]`）呼出半透明系统面板，集中控制 5 大核心地标瞬移/GPS 路线、昼夜天光与万家灯火（`[L]`）、轻轨穿楼/跨江体验（`[T]`）、车头远光灯（`[H]`）、3D 雷达视野（`[M]`）及可选 FPS/WebGPU 遥测角标，常态保留 92%+ 纯净电影视野
- **核心地标巡礼与 3D 导航**：按 **`1` ~ `5`** 顺向直面巡礼 **洪崖洞吊脚楼、解放碑纪念碑、来福士横向水晶连廊、千厮门天梭塔、轻轨穿楼观景台**；在 `[Tab]` 面板或左下角 3D 雷达中点击任意街道/桥梁自动规划区分步行梯坎与驾车高架的三维分层 GPS 路线
- **穿楼单轨与跨江轨道乘车观景**：按 **`T`** 键（或点击右上角 `乘轨穿楼 [T]`）无缝登车跟随 **轨道 2 号线（穿过 15 层商住楼 6F–8F 站厅并进站停靠）** 与 **轨道 6 号线（穿行千厮门大桥下层钢桁架箱梁过江）** 环视山城；主城干道同步运行 48 辆具备物理分级唤醒碰撞的重庆「黄色法拉利」出租车与社会车流
- **GTA 立体分层雷达缩放**：按 **`M`** 键（或点击雷达右上角按钮）在 **3D 倾斜战术街区模式** 与 **渝中半岛两江全景模式** 间平滑切换
- **昼夜暮色光照切换**：按 **`L`** 键（或点击右上角时段按钮）在 **山城晴朗日光** 与 **渝中鎏金暮色** 间实时切换

## License

MIT
