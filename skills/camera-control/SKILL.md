---
name: camera-control
description: 操作本地监控摄像头（抓拍发图、AI看图巡检、云台转向与预置位管理、物理隐私遮蔽、人形自动追踪、隐私门禁、人物录像分类清理、迎宾认人、4K原片回放剪辑归档与校时）。凡涉及查看监控、找人找物、调整云台或管理录像时读取本技能。
---

# 本地监控摄像头操控技能（`camera-control`）

本技能指导 F.R.I.D.A.Y. 通过 `run_plugin({ plugin: "camera", pluginAction, args })` 直接操作本地 ONVIF/RTSP 监控摄像头与 `196` 本地 4K 录像服务。**不要**把常规监控查看或云台控制派发给慢速后台 Worker。

---

## 1. 硬件与宿主硬边界

1. **仅支持云台转动与预置位，无光学变焦**：`zoom` 恒为 `0`，切勿尝试拉近/放大特写；需要换视角时只用 `presets` 或 `ptz`。
2. **单回合视觉调优上限 3–4 次**：宿主会对单回合 `ptz` / `presets(goto)` / `snapshot` / `analyze` 实施次数上限保护；达到上限或已看清目标时立即停止调整，直接汇总当前画面结论。
3. **高危删除必须确认**：`delete-raw`、`delete-saved`、`prune-unmarked-day` 涉及不可逆删除本地录像，必须由老板明确指令并确认后再执行。
4. **隐私安全优先**：本地离线隐私门禁（`privacy-guard`）会在图片外发云端分析前拦截敏感画面；绝不绕过隐私检查，也绝不在语音/文字中念出摄像头密码或底层文件路径。

---

## 2. 高频场景标准流程

### A. 看一眼监控 / 发实时抓拍图
- **需要文字回答画面内容**（如“看看客厅里有没有人/宠物在干嘛”）：
  - 调 `analyze({ prompt: "针对老板问题的具体描述", stageFile: 需要同时发图时为 true })`。
- **只需要实时原图**：
  - 调 `snapshot({ quality: "main", stageFile: true })`。
- **微信 / Telegram 发图**：拿到 `stagedFileName` 后，**同一回合直接调用 `send_file({ name: stagedFileName })`**，不要先问“要不要发给你”。
- 若抓拍/看图提示当前已开启物理隐私遮蔽，直接如实告知老板并询问是否需要关闭遮蔽，**不要**未经允许擅自关闭隐私遮蔽。

### B. 找人、找物与云台预置位闭环
1. 先调 `presets({ op: "list" })` 查看已有预置位。
2. 若目标区域已有预置位：直接 `presets({ op: "goto", name: "预置位名" })`（或传 `presetToken`，两者同时传入时编号优先），随后调 `analyze` 检查画面。
3. 若无预置位或需微调：调 `ptz({ direction: "left"|"right"|"up"|"down"|"stop", speed: 0.3~0.6, durationMs: 300~1000 })`，再 `analyze` 观察结果，最多迭代 3–4 次。
4. 需要保存当前角度为新预置位：`presets({ op: "set", name: "名称", presetToken?: "槽位号" })`。

### C. 物理隐私遮蔽与端侧功能开关
- **隐私遮蔽**：`privacy({ enabled: true })`（物理藏镜）或 `privacy({ enabled: false })`（恢复画面）——**必须显式传 `enabled` 布尔值**。
- **人形自动追踪**：`track({ enabled: true|false, peopleOnly: true })`——**必须显式传 `enabled`**。
- **其他端侧开关**（指示灯 `led`、宽动态 `wideDynamic`、3D 降噪 `noiseReduce3d`、畸变矫正 `ldc`、每周定时重启 `timingReboot`）：先 `features({ op: "get" })` 查看，再 `features({ op: "set", ... })`。

### D. 4K 本地原片查询、剪辑与归档
- **列出录像**：`recordings({ bucket: "raw"|"saved", date: "YYYY-MM-DD", personFilter: "all"|"person"|"empty"|"unknown" })`。
- **截取短片发给老板**：`clip({ startSec, durationSec: 30, stageFile: true })` → 同回合 `send_file({ name: stagedFileName })`。
- **保护与收藏**：`mark-raw({ relPath, marked: true })`（防止循环清理误删）或 `archive({ relPath })`（无损复制到 `saved/`）。
- **存储健康与校时**：排查断录/磁盘占用用 `storage-alert({ op: "status"|"check" })` 与 `status`；断外网时钟偏移用 `ntp-sync`。

### E. 人物分类清理与纯本地迎宾认人
- **人物片段分类（YOLOv8n）**：`person-classifier({ op: "status"|"config"|"scan-now"|"test" })`（高召回防误删优先）。
- **纯本地迎宾认人（SCRFD + ArcFace，画面永不出网）**：`greeter({ op: "status"|"config"|"download-models"|"index-refs"|"upsert-person"|"enroll-current"|"rearm"|"scan-lan"|"test" })`。
- **语音汇报注意**：在小爱音箱回复迎宾/监控状态时，只用 1–2 句纯中文口语报结论，严禁照念 `greetedToday`、`awayResetMinutes`、`lastMotionAt` 等英文字段名。
