# 开源 3D 资产署名与许可说明（Third-Party Assets）

本项目在 Phase 3（路线 A）中引入了以下合规 CC0-1.0 开源公共领域高精度母版资产，并在本地 Blender 5.1 中完成了尺寸归一化、骨骼动作筛选、轮拱物理对齐、材质精修与 Meshopt 轻量化重烘焙：

1. **第三人称骨骼动画主角（`apps/web-client/public/models/hero_explorer.glb`）**
   - 源资产：`anime-gamer-girl.glb`（来自 [`mintdotgg/free-animated-3d-characters`](https://github.com/mintdotgg/free-animated-3d-characters)）
   - 许可协议：**CC0 1.0 Universal（Public Domain）**
   - 工程精修：在 Blender 5.1 中保留 `Idle` / `Walk` / `Run` / `Jump` 四态真实动捕轨道，校准至 `1.74m` 标准身高、贴地基准与 WebP+Meshopt 压缩。

2. **主角专属流线型座驾与全城 48 辆 AI 车流（`mountain_suv.glb` & `ai_chongqing_car.glb`）**
   - 源资产：`CarConcept.glb`（来自 [`KhronosGroup/glTF-Sample-Assets`](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models/CarConcept)）
   - 许可协议：**CC0 1.0 Universal（Public Domain）**
   - 工程精修：在 Blender 5.1 中剥离不可见机舱部件、对齐 `2.80m` Rapier3D 四轮物理轴距、拆分独立前后 LED 发光灯组与左右原点对齐车轮，并将重负载透射玻璃优化为 PMREM 高反清漆全景玻璃；同步提炼轻量化五件套供 48 辆重庆「黄色法拉利」AI 车流合批实例化。

3. **地理底图与路网数据（`yuzhong_0_0.glb`）**
   - 高程数据：AWS Open Data Mapzen Terrarium DEM（Public Domain）
   - 矢量建筑与路网：© OpenStreetMap Contributors（ODbL）
