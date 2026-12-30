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

1. **先核状态，按实际回执汇报（严禁假成功）**：禁止把「发了按键 / 点了一下」当成成功，必须核对回执字段（`awake`、`packageName`、`className`、`focusedText`、`changed`/`navChanged`、`isPlaying`、`audioActive` 及 `warning`/`hint`）确认真实结果后再汇报：
   - 只要 `isPlaying: true` 或 `audioActive: true`，**绝不可**汇报「已停止播放」或「已退回首页」；
   - 只要 `act(click)` 返回 `changed: false`、`navChanged: false` 或焦点/页面未跳，**绝不可**汇报「已点开 / 已选上」。
2. **绝不快速盲连发多个 `ok`（确认键）**：TV 应用（尤其影视仓等点播 App）加载详情页和起播需要时间，盲连发 `["ok","ok"]` 或 `["down","ok","ok"]` 极易误触或漏切全屏。必须单步操作、确认页面已切换后再执行下一步。
3. **影视仓点播默认必须切全屏**：影视仓（`com.huawei.himovceie`）点进历史记录或搜索结果后，默认停在 `DetailActivity` 的左上角小窗预览（`com.huawei.himovceie:id/previewPlayerBlock`），**不是全屏**！只要老板让打开/播放某影片（而非仅看简介），进入 `DetailActivity` 后**必须自动再 `ui_tree` 找到 `previewPlayerBlock` 并点击切全屏**，确认切入全屏播放后再汇报，绝不让老板二次催促全屏。
4. **区分「连接/查看」与「开关机」**：用户说「帮我连电视」「看看电视状态」只调用 `mcp__tv__status`，绝不触发 `mcp__tv__power`。
5. **区分「关电视」与「只关屏/息屏听歌」**：
   - 「关电视 / 电视待机」→ `mcp__tv__power({ state: "off" })`（走原生 STR 休眠，声音与画面全停）；
   - 「关掉电视屏幕但继续放歌 / 息屏听歌 / 只关背光」→ `mcp__tv__display({ screenOff: true })`（保留音频播放）；要恢复亮屏调 `mcp__tv__display({ screenOff: false })`。
6. **遥控语境里的「确认 / 确定」是按 OK 键**：当用户明确下达遥控指令（如「往下按两下然后按确认」「长按确认」「按一下菜单」）时，直接执行 `mcp__tv__keys`，不要反问用户是不是在口头确认。
7. **音量只走 `mcp__tv__volume`**：电视端已原生接入 `AudioManager.STREAM_MUSIC`，支持绝对值（如 `level: 15`）、步进（`delta: +5` / `-5`）和静音（`mute: true/false`），响应精确且可信。
8. **让「挑个好看的 / 换一个」时主动结合口味选播**：严禁盲点首页第 1 个或机械右移，也不要把选择题反推给老板。必须先调 `ui_tree` 通读所有可见候选标题，结合老板的观影与内容偏好（必要时先调 `search_memory` 检索兴趣记忆）精选 1 个直接打开并验证起播，再简短说明选了哪期。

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

### E. 影视仓导航、历史播放与自动全屏
1. 先 `mcp__tv__open_app({ app: "影视仓" })` 确保进入前台。
2. 调 `mcp__tv__ui_tree()` 查看当前页面节点和 `focused` 焦点位置；如果海报/卡片缺少文字标签，再调 `mcp__tv__screenshot()` 视觉确认。
3. 优先用 `mcp__tv__act({ action: "click", id })` 或 `clickText` 精准点击进入搜索或历史列表，再选中目标影片进入 `DetailActivity`（**严禁**一步连发 `["down","ok","ok"]`）。
4. **必做全屏收尾**：进入 `DetailActivity` 后，影视仓默认只在左上角 `com.huawei.himovceie:id/previewPlayerBlock` 小窗预览；立刻再调 `mcp__tv__ui_tree()` 找到 `previewPlayerBlock` 节点并 `mcp__tv__act({ action: "click", id })` 切到全屏，确认画面/播放态正常后再回复已开始全屏播放。

### F. B 站 TV（`com.bili.tv.bili_tv_app`）选片、退播与停止播放
1. **退出当前播放页**：B 站 TV 播放中单次 `back` 往往只弹“再按一次退出”提示、视频仍在播放。要退回推荐列表请发 `mcp__tv__keys({ keys: ["back", "back"] })`，并确认回执 `isPlaying: false` 且 `focusedText` 已回到视频卡片列表，再继续选片。
2. **停止播放并回桌面**：先尝试 `mcp__tv__media({ command: "stop" })`；若回执仍显示 `isPlaying: true` 或 `audioActive: true`（B 站常不注册 MediaSession），先 `keys(["back", "back"])` 退出播放页（或 `act({ action: "force_stop", app: "B站" })`）确认停播后，再发 `keys(["home"])` 并核对 `packageName` 已回到桌面且 `isPlaying: false`。
3. **打开选定视频卡片**：B 站部分自绘卡片会静默忽略无障碍 `ACTION_CLICK`；若 `act({ action: "click", id })` 回执 `changed: false`、`navChanged: false` 或出现 `warning`，立刻依据 `ui_tree` 中当前 `focused` 卡片与目标卡片的相对位置，改用 `mcp__tv__keys`（方向键 + `ok`）选中并核验进入播放页（`focusedText` 变成播放页时间/进度或 `isPlaying: true`）后再汇报。
4. **按老板口味主动挑片**：先调 `ui_tree({ maxNodes: 80 })` 读全屏推荐卡片标题（必要时先 `search_memory` 查老板的观影/B 站兴趣偏好），从中主动选最贴合口味的 1 个直接打开并验播，不在语音里反问推给老板选。

### G. 中文搜索与文字输入
1. 用 `ui_tree` 找到搜索框（`editable: true` 或搜索入口），先点击/聚焦输入框。
2. 调用 `mcp__tv__act({ action: "set_text", id, text: "关键词", submit: true })`（TV 端会通过无痕 IME 桥接自动写入中文并恢复原搜狗输入法）。
3. 再用 `ui_tree` 或 `screenshot` 核对搜索结果并选择播放。

---

## 4. 小爱语音汇报规范

- 在小爱音箱（`xiaoai`）上操作电视，回复控制在 **1 句简短口语**，直接报真实结果（例如：`电视音量已调到 15。 [[END]]`、`电视已经切到电影模式，背光调到 60 了。 [[END]]`、`已经关掉电视屏幕，声音还在继续放。 [[END]]`）。
- 绝不在语音里念 `packageName`、`a11yBound`、`uinputReady`、`isPlaying` 等英文字段名。
