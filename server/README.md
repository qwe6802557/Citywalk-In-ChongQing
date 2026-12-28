# Citywalk-In-ChongQing 权威物理游戏服务端（Phase 4 预留）

本目录用于承载联机阶段（Milestone 4）的 **Rust 高性能开放世界游戏服务端**，与 Web 客户端的 `@dimforge/rapier3d` 及 `@chongqing/protocol` 保持同构契约。

## 规划技术栈

- **异步运行时与网关**：`tokio` + `axum` + `wtransport`（HTTP/3 QUIC `WebTransport` 低延迟数据报传输，兼容二进制 WebSocket）
- **无头世界循环与物理同构**：Headless `bevy_ecs`（30Hz 固定帧率 Tick）+ 原生 `rapier3d`（服务端载具与地形权威碰撞、三维空间哈希 AOI 广播）
- **空间与会话存储**：PostgreSQL（`PostGIS` 三维城市空间触发域与车库角色存档）+ Redis（在线分线与交通状态）
