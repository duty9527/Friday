---
name: tv-control
description: 控制客厅智能电视（小米/红米 Android TV）：原生开关机与息屏听歌、背光/画质/护眼/色温/HDMI信号源/音频输出切换、精确调音量与静音、播放/暂停/选集/进度、打开或强杀重启应用（影视仓/B站/YouTube/电视直播/桌面）、全按键与长按导航、中文搜索输入与免限频截屏确认。凡涉及操作、查询或诊断电视时使用本技能，并直接调用 mcp__tv__* 工具。
---

# 客厅智能电视操控技能（`tv-control`）

本技能指导 F.R.I.D.A.Y. 通过内置 **TV MCP Server（`mcp__tv__*`）** 直接控制客厅智能电视（底层对接电视端 `:8989` HTTP Agent v3 + 本机 `127.0.0.1:8990` 轻量 `/dev/uinput` Helper + 小米 `TvService` / Amlogic `SystemControlManager` 原生硬件接口，仅在彻底待机冷唤醒或无 Helper 兜底时才使用小爱 LX06 红外）。

**不要**通过 `start_work` 派发后台 Worker 或依赖旧插件来操作电视；直接调用 `mcp__tv__*` 工具即可低延迟完成。

---

## 1. 工具速查

| 工具 | 用途 | 关键参数 |
|---|---|---|
| `mcp__tv__status` | 查询电视在线/亮屏/息屏状态、前台应用与焦点、音量/静音、真实播放态（`isPlaying`/`audioActive`/`mediaTitle`）、背光/画质/信号源/音频输出、ADB 与 Helper 就绪态 | `includeApps?: boolean` |
| `mcp__tv__power` | **幂等**开关机（关机优先走小米原生 `TvService 5600` 确定性 STR 休眠，开机自动恢复息屏状态或走 LX06 红外唤醒） | `state: "on" \| "off" \| "toggle"` |
| `mcp__tv__display` | 读写电视原生硬件显示与输入输出：息屏听歌（`screenOff`）、背光亮度（`backlight`）、画质模式（`pictureMode`）、色温（`colorTemp`）、护眼模式（`eyeProtection`）、HDMI/AV/桌面直切（`inputSource`）、扬声器/HDMI ARC 音频输出（`audioOutput`） | `screenOff?`, `backlight?`, `pictureMode?`, `colorTemp?`, `eyeProtection?`, `inputSource?`, `audioOutput?` |
| `mcp__tv__volume` | 走本机 `AudioManager` 精确读写音量与静音（绝不走 DLNA、不盲按红外音量键） | `level?`, `percent?`, `delta?`, `mute?` |
| `mcp__tv__media` | 读取真实播放态或发送本机 `MediaSession` 播控指令 | `command?: "status"\|"play"\|"pause"\|"play_pause"\|"stop"\|"next"\|"previous"\|"fast_forward"\|"rewind"\|"seek"`, `positionSec?`, `deltaSec?` |
| `mcp__tv__open_app` | 按中英文别名或包名启动应用，支持 `restart: true` 先强杀再重开卡死应用，并事件驱动等待其进入前台 | `app`, `restart?`, `listApps?`, `waitForegroundMs?` |
| `mcp__tv__keys` | 发送单键、连按、**长按（`longPress` / `"long_ok"`）**及事件驱动按键序列，支持 `menu`/`source`/`settings`/`del`/翻页/换台等全按键原生注入 | `keys: [...]`, `waitChangeMs?`, `stopOnNoChange?`, `useIr?` |
| `mcp__tv__ui_tree` | 读取无障碍 UI 节点树（含 `id`、`text`、`desc`、`bounds`、`focused`、`clickable`、`editable`） | `maxNodes?` |
| `mcp__tv__act` | 执行精准界面或系统动作：点击节点/文字/坐标、聚焦、**无痕 IME 中文输入**、滚动、全局键、打开 URI、**强杀应用（`force_stop`）**、唤醒 | `action`, `id?`, `clickText?`, `text?`, `submit?`, `direction?`, `name?`, `app?`, `package?` |
| `mcp__tv__screenshot` | 截取实时 JPEG 画面供视觉识别（Helper 在线时走免限频快速 `screencap`，掉线时自动回退无障碍截屏） | `maxWidth?`, `quality?` |

---

## 2. 核心铁律（严禁违背）

1. **先核状态，按实际回执汇报**：禁止猜测电视是否在播、是否已开机或已进入目标页。每次关键跳转或播放操作后，用回执字段（`awake`、`packageName`、`focusedText`、`isPlaying`、`audioActive`、`backlight`、`pictureMode`、`inputSource`）或 `ui_tree` / `screenshot` 验证真实结果再汇报。
2. **绝不快速盲连发多个 `ok`（确认键）**：TV 应用（尤其影视仓等点播 App）加载详情页和起播需要时间，盲连发 `["ok","ok"]` 极易误触或来不及响应。必须单步操作、确认页面已切换后再执行下一步。
3. **区分「连接/查看」与「开关机」**：用户说「帮我连电视」「看看电视状态」只调用 `mcp__tv__status`，绝不触发 `mcp__tv__power`。
4. **区分「关电视」与「只关屏/息屏听歌」**：
   - 「关电视 / 电视待机」→ `mcp__tv__power({ state: "off" })`（走原生 STR 休眠，声音与画面全停）；
   - 「关掉电视屏幕但继续放歌 / 息屏听歌 / 只关背光」→ `mcp__tv__display({ screenOff: true })`（保留音频播放）；要恢复亮屏调 `mcp__tv__display({ screenOff: false })`。
5. **遥控语境里的「确认 / 确定」是按 OK 键**：当用户明确下达遥控指令（如「往下按两下然后按确认」「长按确认」「按一下菜单」）时，直接执行 `mcp__tv__keys`，不要反问用户是不是在口头确认。
6. **音量只走 `mcp__tv__volume`**：电视端已原生接入 `AudioManager.STREAM_MUSIC`，支持绝对值（如 `level: 15`）、步进（`delta: +5` / `-5`）和静音（`mute: true/false`），响应精确且可信。

---

## 3. 高频场景标准流程

### A. 开关机与息屏听歌
- 开机：`mcp__tv__power({ state: "on" })`；若本来已亮屏会安全空操作（`noop: true`），若处于息屏听歌态会瞬间亮屏恢复原背光。
- 关机：`mcp__tv__power({ state: "off" })`；优先走原生 `TvService 5600` STR 休眠，执行后核对 `afterAwake: false`。
- 息屏听歌：`mcp__tv__display({ screenOff: true })`；恢复亮屏：`mcp__tv__display({ screenOff: false })`。

### B. 画面、背光、护眼与信号源直切
- 「电视太亮了 / 背光调到 60」→ `mcp__tv__display({ backlight: 60 })`
- 「电视调成电影模式 / 游戏模式 / 标准模式」→ `mcp__tv__display({ pictureMode: "movie" | "game" | "standard" })`
- 「打开护眼模式 / 色温调暖一点」→ `mcp__tv__display({ eyeProtection: true, colorTemp: "warm" })`
- 「切换到 HDMI 1 / HDMI 2 / AV / 回到桌面」→ `mcp__tv__display({ inputSource: "hdmi1" | "hdmi2" | "av1" | "android" })`（直达切换，无需盲按信号源键）
- 「切换回音壁 / HDMI ARC / 电视扬声器」→ `mcp__tv__display({ audioOutput: "arc" | "speaker" })`

### C. 精确音量与播放控制
- 「把电视音量调到 20」→ `mcp__tv__volume({ level: 20 })`
- 「电视声音大一点 / 小一点」→ `mcp__tv__volume({ delta: 5 })` 或 `{ delta: -5 }`
- 「电视静音 / 取消静音」→ `mcp__tv__volume({ mute: true })` / `{ mute: false }`
- 「暂停电视 / 继续播放 / 下一集 / 快进 30 秒」→ `mcp__tv__media({ command: "pause" | "play" | "next" })` 或 `mcp__tv__media({ command: "fast_forward", deltaSec: 30 })`；如某第三方播放器未响应 MediaSession，再查看 `ui_tree` 或发送 `mcp__tv__keys({ keys: ["ok"] })`。

### D. 打开或强杀重启应用
- 常用别名直接传入 `mcp__tv__open_app({ app })`：`影视仓` / `tvbox`、`B站` / `bilibili`、`YouTube` / `smarttube`、`电视直播` / `我的电视`、`久久影视`、`桌面` / `主页`。
- 当用户说「影视仓卡死了，帮我重启一下」→ `mcp__tv__open_app({ app: "影视仓", restart: true })`（或先 `mcp__tv__act({ action: "force_stop", app: "影视仓" })`）。
- 不确定包名时，先调 `mcp__tv__open_app({ listApps: true })` 查真实安装列表。

### E. 应用内导航与「影视仓播放历史第一条」
1. 先 `mcp__tv__open_app({ app: "影视仓" })` 确保进入前台。
2. 调 `mcp__tv__ui_tree()` 查看当前页面节点和 `focused` 焦点位置；如果海报/卡片缺少文字标签，再调 `mcp__tv__screenshot()` 视觉确认。
3. 优先用 `mcp__tv__act({ action: "click", id })` 或 `clickText: "历史"` 精准点击；若需方向键移动、长按菜单或打开系统设置，使用 `mcp__tv__keys`（如 `["menu"]`、`[{ key: "ok", longPress: true }]`）并检查返回的 `focusedText` / `changed`。
4. 进入历史列表后，选中第一条按一次 `ok` 进入详情页或播放器，**等待界面稳定后**再通过 `mcp__tv__media({ command: "status" })` 或 `ui_tree` 确认 `isPlaying: true` / `audioActive: true`（若停在详情页的「播放/继续播放」按钮上，再点一次确认）。
5. 只有真正观测到播放开始才回复「已开始播放」；若停在中间页，如实说明当前停在哪个界面。

### F. 中文搜索与文字输入
1. 用 `ui_tree` 找到搜索框（`editable: true` 或搜索入口），先点击/聚焦输入框。
2. 调用 `mcp__tv__act({ action: "set_text", id, text: "关键词", submit: true })`（TV 端会通过无痕 IME 桥接自动写入中文并恢复原搜狗输入法）。
3. 再用 `ui_tree` 或 `screenshot` 核对搜索结果并选择播放。

---

## 4. 小爱语音汇报规范

- 在小爱音箱（`xiaoai`）上操作电视，回复控制在 **1 句简短口语**，直接报真实结果（例如：`电视音量已调到 15。 [[END]]`、`电视已经切到电影模式，背光调到 60 了。 [[END]]`、`已经关掉电视屏幕，声音还在继续放。 [[END]]`）。
- 绝不在语音里念 `packageName`、`a11yBound`、`uinputReady`、`isPlaying` 等英文字段名。
