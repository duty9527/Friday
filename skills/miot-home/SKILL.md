---
name: miot-home
description: 控制全屋米家智能家居与 BE6500 Pro 中枢（蓝牙 Mesh 灯/开关/插座单控与批量开关、空气炸锅烹饪、客厅/卧室红外空调、小爱音箱原字喊话与 NLP 指令、米家极客版自动化规则/定时/变量/日志与本地场景）。凡涉及操作全屋智能家居或编排自动化时读取本技能。
---

# 全屋米家智能家居操控技能（`miot-home`）

本技能指导 F.R.I.D.A.Y. 通过 `run_plugin({ plugin: "miot", pluginAction, args })` 控制全屋智能设备与小米 BE6500 Pro 本地路由中枢。**不要**把日常家电控制派发给慢速后台 Worker；注意**电视不属于 MIoT**，操作电视请改读 `tv-control` 技能并直调 `mcp__tv__*`。

---

## 1. 核心铁律

1. **`protectedDevices` 防误关红线**：鱼缸补光灯/过滤插座/网络维生设备等属于受保护设备。批量开关（`mesh.batch`）与手动场景（`scene.run`）默认自动跳过受保护设备；**除非老板明确点名要求关闭该设备，否则绝不擅自传 `includeProtected: true` 或 `confirmProtected: true`**。
2. **严格区分 `say`（原字喊话）与 `command`（小爱 NLP 控制）**：
   - 老板说「喊一句」「大喊一声」「让小爱播报……」「告诉客厅/卧室……」→ **一律用 `say`**（原文 TTS 播报，默认客厅 LX06，指定 `device: "卧室小爱"` 走 OH2P 原文播报且不回退 LX06；可按需传 `volume` 与 `restoreVolume: true`）。
   - 只有向 LX06 发送小爱生态自然语言控制指令时才用 `command`（默认静默执行，`speakReply: true` 才朗读回复），**绝不用 `command` 做原字喊话**。
3. **红外空调必分房间且范围 16–31℃**：
   - 家里存在多台空调（如客厅空调、卧室空调）时，名称歧义会报错；必须明确传 `room`（`"客厅"` 或 `"卧室"`），无法确定时直接追问老板。
   - 红外空调是虚拟设备，无真实状态回读；汇报时只说明“已发送指令”，不编造当前室温或运行状态。
4. **多设备复合指令逐项核对**：同一句点名多个设备时，逐一核对每个设备的名称与目标动作（开 vs 关）以及实际返回回执，绝不把「打开」做成或报成「关闭」。

---

## 2. 高频场景标准流程

### A. 查全屋或单设备实时状态
- **问“家里哪些灯开着 / 看看设备状态”**：调 `devices({ live: true, category: "light" })`（或去掉 `category` 查全屋），实时读取蓝牙 Mesh 开关与空气炸锅状态。
- **查单个设备**：调 `get({ device: "设备名", room?: "房间" })`。

### B. 灯、开关、插座与批量控制
- **单控**：`set({ device: "卧室灯", on: true|false })` 或 `{ device: "卧室灯", toggle: true }`。
- **全屋/按房间批量开关蓝牙 Mesh 灯与插座**：`mesh({ op: "batch", on: true|false, room?: "客厅" })`（自动尊重 `protectedDevices`）。

### C. 红外空调控制
- `set({ device: "空调", room: "卧室", on?: true|false, temperature?: 26, mode?: "cool"|"heat"|"auto"|"dry"|"fan", fanSpeed?: "auto"|"low"|"medium"|"high" })`。
- 支持在单次调用里组合温度/模式/风速，底层会自动拼装带房间前缀的中文指令经 LX06 静默执行。

### D. 空气炸锅烹饪控制
- 查状态：`cook({ op: "status" })`（返回工作状态、目标温度/时长、剩余分钟、故障码）。
- 启动：`cook({ op: "start", tempC: 180, minutes: 15, recipe?, preheat?, appointMinutes?, foodQuantity? })`。
- 暂停 / 继续 / 停止：`cook({ op: "pause"|"resume"|"stop" })`。
- **物理互锁**：如果炸锅返回“炸篮被拉出/抽锅暂停”，停止重复点火，直接提醒老板推回炸篮。

### E. 米家自动化极客版（`geek`）与本地手动场景（`scene`）
- **查看/启停极客版规则**：`geek({ op: "list" })`、`geek({ op: "get", id | name })`、`geek({ op: "enable"|"disable"|"toggle", id | name })`。
- **快速建定时自动化**：优先使用 `geek({ op: "create-schedule", name, rules: [{ time: "22:00", device | did | room, on: false, days? }] })`；写操作可先传 `dryRun: true` 校验计划。
- **变量、日志与 8086 画布**：`geek({ op: "logs", limit: 20 })`、`geek({ op: "vars"|"var-get"|"var-set"|"var-create"|"var-delete", ... })`、`geek({ op: "url" })`。
- **本地手动场景**：先 `scene({ op: "list" })` 获取 `id`，再 `scene({ op: "run", id })`。
