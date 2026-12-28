# Citywalk-In-ChongQing 工程开发准则

## Andrej Karpathy 四大工程原则

- **Think Before Coding**：动手前显式对齐架构假设与边界权衡；遇到歧义先确认，绝不静默猜测。
- **Simplicity First**：以最少且直接的代码解决真实问题；拒绝过度抽象、单次包装层与假想特性。
- **Surgical Changes**：改动精确聚焦目标范围，不触碰无关正常运行代码，不遗留废弃变量。
- **Goal-Driven Execution**：每次变更均以类型检查、ESLint 零警告与构建运行闭环作为完成标准。

## 代码洁净度与架构红线

- **简洁意图注释**：保留必要的接口契约说明、方法职责说明与关键状态/算法变量说明（解释 Why）；严禁出现 `1 / 2 / 3`、`第一步 / 第二步` 等步骤序号式流水账注释。
- **零冗余引用**：严格删除一切未使用的 `import` 导入与未使用的局部变量或参数。
- **杜绝兜底代码**：严禁静默吞错的空 `catch`、掩盖数据契约异常的多层默认值回退或伪造降级数据，确保契约边界清晰、错误显式暴露。
- **引擎与 UI 严格解耦**：`apps/web-client/src/engine` 与 `game` 层保持纯 TypeScript 数据驱动，严禁将 Three.js `Object3D`、矩阵或 Rapier3D 物理对象放入 Vue 响应式代理（`ref` / `reactive`）。
