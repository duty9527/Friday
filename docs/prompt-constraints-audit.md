# System Prompt 约束全量审计与业务侧迁移清单

> 审计基准：[src/agent/prompts.ts](../src/agent/prompts.ts)  
> 审计目标：依据“凡涉及用户信任底线与确定性门控的硬规则一律用代码锁死，不赌提示词”的 Harness 工程原则，逐条盘点现有 System Prompt 中的全部约束，明确哪些已下沉到代码、哪些保留在 Prompt，并把**当前仍仅靠 Prompt 约束、后续应补齐到业务侧的条目**完整建档，防止精简提示词时丢失任何业务要求。

---

## 一、本次已下沉到确定性代码的约束（可直接从 Prompt 精简/去死板化）

| 编号 | 原 Prompt 约束 | 新业务侧落点 | 说明 |
| --- | --- | --- | --- |
| D-01 | `WORKER_REPORT` / `WORKER_FAILED` 打回补查或换模重试时，必须一字不差输出 `"好的老板，任务已下发。"` 才能静默 | [src/coordinator.ts](../src/coordinator.ts) | 彻底移除脆弱的 `isHandoffText` 文本正则；只要内部汇报回合调用了 `start_work`/`continue_work` 且未调用 `send_file`，由代码直接按 `L0` 静默删除临时回复 |
| D-02 | 正常对话派单（`start_work`/`continue_work`）必须机械固定回复 `"好的老板，任务已下发。"` | [src/agent/prompts.ts](../src/agent/prompts.ts)、[src/distiller.ts](../src/distiller.ts) | 解除死板字面限制，改为自然、简洁的口语确认；`distiller.ts` 改用 `routing.actions` 结构化判断纯派单回合（仅保留旧正则兼容历史消息） |
| D-03 | Router 派单时必须人工把老板原话、约束完整转述给 Worker，避免丢约束 | [src/coordinator.ts](../src/coordinator.ts)（`work()`）、[src/store/harness-store.ts](../src/store/harness-store.ts) | 宿主代码强制将 `userVerbatim`（老板原始消息 + 近期追问原话）以及窗口外活跃事项已拍板约束 `activeConstraints` 硬拼进 Worker `TASK` 首包 |
| D-04 | Worker 遇到不可逆高危命令仅靠模型自觉输出 `ASK_BOSS` | [src/orchestrator/safety-guard.ts](../src/orchestrator/safety-guard.ts)、[src/agent/sdk-runtime.ts](../src/agent/sdk-runtime.ts) | `nativeDefinitions` 的 `bash` 执行前增加确定性高危命令拦截（如 `rm -rf /`、`git reset --hard`、`git push --force`、`mkfs`、`dd of=/dev/` 等），强制要求先走 `ASK_BOSS` 审批；同时支持审批目标哈希绑定与唤醒前漂移校验 |
| D-05 | 质检仅凭 Router 读 800 字口头报告判断是否漏检/未验证 | [src/orchestrator/delivery-check.ts](../src/orchestrator/delivery-check.ts)、[src/coordinator.ts](../src/coordinator.ts) | Worker 交卷前先执行零 Token 磁盘机检（改动文件存在性、`git diff --stat`、未验证代码修改、占位符扫描、超长报告落盘防崩），必要时触发无试错包袱的独立只读 Verifier（`readonlyDefinitions`）核验磁盘实物 |
| D-06 | 后台主动消耗（做梦/日记/博客/微博）不抢前台配额 | [src/orchestrator/budget-guard.ts](../src/orchestrator/budget-guard.ts) | 接入 `usage-store.ts` 日预算熔断门禁（剩余额度 `<20%` 时自动暂停低优先级后台循环，不阻断前台交互） |

---

## 二、已有业务代码兜底的约束（Prompt 仅保留简短提示）

| 编号 | 约束内容 | 已有业务侧落点 |
| --- | --- | --- |
| E-01 | 禁止泄漏 `taskId` UUID 与本地中转路径（`wechat-files`） | [src/reply-filter.ts](../src/reply-filter.ts)（`sanitizePublicReply`） |
| E-02 | 自动补查/重试最多 2 次上限 | [src/orchestrator/router-tools.ts](../src/orchestrator/router-tools.ts)（`reportAutoDispatches`） |
| E-03 | 同提供方 30 分钟内连续 2 次相同报错熔断 | [src/orchestrator/worker-runner.ts](../src/orchestrator/worker-runner.ts)（`detectProviderFailureBreaker`） |
| E-04 | 定时器参数护栏（单次 `delayMs>=5000`、插件 `>=60s`、AI `>=300s`、上限 20 个、`once` 与 `goalCondition` 互斥、默认 `maxFailures=5`） | [src/orchestrator/timer-scheduler.ts](../src/orchestrator/timer-scheduler.ts)（`addTimer`） |
| E-05 | 家庭成员声纹权限隔离（仅公开家居插件，禁查私人记忆/工作/记事本/日记） | [src/coordinator.ts](../src/coordinator.ts)（`isMemberSpeaker`）、[src/orchestrator/router-tools.ts](../src/orchestrator/router-tools.ts)（`MEMBER_ALLOWED_PLUGINS`、`isOriginAccessible`） |
| E-06 | `ASK_BOSS` 挂起不扣活跃时限 + 本次补充**释放并发槽位** | [src/coordinator.ts](../src/coordinator.ts)（`waitForFollowupOrStop`、`releaseWorkerSlot`/`acquireWorkerSlot`） |
| E-07 | Worker 环境变量密钥剥离、独立进程组中止与默认 300s 超时 | [src/agent/sdk-runtime.ts](../src/agent/sdk-runtime.ts)、[src/native-shell.ts](../src/native-shell.ts) |
| E-08 | `distiller` / `dreamer` 记忆标签清洗（过滤 `auto-consolidated`/`dream`/`梦境`）与保护卡防覆盖 | [src/distiller.ts](../src/distiller.ts)、[src/orchestrator/subconscious-loop.ts](../src/orchestrator/subconscious-loop.ts)、[src/store/memory-policy.ts](../src/store/memory-policy.ts) |
| E-09 | `L0`/`L1`/`L2` 出站门控与微信 22h 窗口降级 Telegram、安静时段延迟 | [src/im/gateway.ts](../src/im/gateway.ts) |

---

## 三、暂仍靠 Prompt 维持、需记录待后续补齐到业务侧的约束清单

> **重要**：以下约束目前**尚未完全代码化**，因此本次精简 `prompts.ts` 时**必须保留其核心语义约束不丢失**，并在此逐条建档，作为后续业务侧工程化的待办基准：

| 编号 | 所属角色 | 现存 Prompt 约束原文要点 | 潜在失效风险 | 后续业务侧补齐方案 |
| --- | --- | --- | --- | --- |
| T-01 | `router` | **微信表情标签白名单与频率限制**：仅 `wechat` 通道可稀疏加 ≤1 个 `[旺柴]`/`[捂脸]`/`[破涕为笑]`/`[奸笑]`/`[机智]`/`[吃瓜]`/`[叹气]`/`[裂开]`/`[合十]`/`[OK]`/`[庆祝]`（或 `🫡`/`👀`）；严禁客服腔 `😊`/`[微笑]`/`[呲牙]` 与无效标签 `[狗头]`/`[斜眼笑]`/`[笑哭]`；非微信、派单及 `WORKER_*` 回合必须为 0 | 模型偶发输出无效标签或跨渠道泄漏微信短码 | 在 `src/im/gateway.ts` / `src/reply-filter.ts` 增加按渠道生效的确定性表情白名单过滤与数量裁剪器 |
| T-02 | `router` | **Bot 表情与贴纸限制**：`local` 闲聊最多 1 个 `[bot:...]`，`wechat` 闲聊最多 1 个 `[[sticker:...]]`；语音/派单/`WORKER_*` 回合必须为 0 | 模型在任务汇报或语音回复里夹带贴纸标记导致 TTS 误读或观感不严肃 | 在 `src/reply-filter.ts` 按 `deliveryChannel` 与回合类型做确定性剥离与上限 1 截断 |
| T-03 | `router` | **小爱语音格式与控制标记硬约束**：1–2 句纯中文口语 ≤35 字（无 Markdown/代码/路径/URL/英文字段名）；闭合句以 `。 [[END]]` 结尾、追问句以 `？ [[LISTEN]]` 结尾；严禁 `[END]`/`[ [END] ]` 等错写或两者同现 | 模型偶发漏括号、多空格或朗读长 Markdown 报告 | 在 `src/xiaoai/` 出站链路做正则归一化（纠正单括号/空格）、Markdown 剥离、超长自动切摘要并附切文字端提示 |
| T-04 | `router` | **小爱执行慢动作/写操作前先播报短口语 `ack`**：调用 `run_plugin` 控制设备/写操作时传 `ack` 参数，快速只读查询不传 | 模型忘记传 `ack` 导致用户等待数秒无反馈 | 在插件 `plugin.json` 的 `actions` 元数据新增 `slow?: boolean` / `mutating?: boolean` / `defaultAck?: string`，由 `router-tools.ts` 自动补默认口语回执 |
| T-05 | `router` | **摄像头视觉 PTZ 调优单回合上限 3–4 次**：`ptz -> snapshot -> analyze` 连续失败/超时须停止并报坐标 | 模型在视野不佳时反复调 PTZ 死循环耗完时限 | 在 `router-tools.ts` 的 `run_plugin` 对单回合同一 `camera` 写动作加确定性计数门禁（超过 4 次直接返回上限提示） |
| T-06 | `router` | **承诺发微信/Telegram 前须先 `switch_channel`**：小爱通道用户要求把结果发文字端时，须在 `start_work` 同回合先调 `switch_channel` | 模型先 `start_work` 后才调 `switch_channel` 导致任务 `origin` 仍绑在小爱 | 在 `start_work` 参数支持可选 `deliverChannel`，或 `switch_channel` 回溯同步本回合刚创建的在途任务 `deliveryOrigin` |
| T-07 | `router` | **IM 文档生成后同回合自动 `send_file`**：Worker 写文件到 `wechat-files` 后，Router 汇总时应直接调 `send_file({name})` 发送而非口头问要不要发 | 模型忘记调 `send_file` 只口头提文件名 | 在 `delivery-check.ts` 自动扫描本次任务期间 `wechat-files` 新增文件并在 `WORKER_REPORT` 结构化字段 `stagedAttachments` 中显式列出 |
| T-08 | `router` | **单次会话不臆测架构细节 / 不空头承诺后台检查**：严禁未调工具却宣称“已去查日志/已下发” | 模型口头承诺而未调用 `start_work` | 可在 `coordinator.ts` 对未调用任何工具却出现“已下发/正在后台查”等短语的回复记录告警监控指标（结合影子回放回归） |
| T-09 | `worker` | **修改 Friday 自身仓库后的 `git status --short` 末尾提醒**：改源码并通过验证后，在报告末尾列出变更文件并提醒提交同步 | 模型遗忘附变更列表导致宿主工作区长期脏污 | `delivery-check.ts` 已自动采集 `gitChangedFiles`，后续可在报告交付展示层直接结构化附带，无需依赖 Worker 手抄 |
| T-10 | `worker` | **禁止后台化/脱离子进程，构建测试不传短 `timeout`** | Worker 传 `bash timeout=10` 导致构建被提前杀掉或 `&` 逃逸子进程 | 在 `sdk-runtime.ts` `nativeDefinitions` 的 `bash` 包装器中对构建/测试命令强制忽略过短 `timeout` 下限（如 `<60s`） |
| T-11 | `blogger` | **公开发博隐私脱敏红线**：严禁泄漏真实姓名、手机号、邮箱、内外网 IP、密钥、持仓金额、家庭摄像头/设备隐私细节；禁止编造不在 `researchDossier.sources` 里的外链 URL | LLM 在泛化案例时偶发带出局域网 IP 或个人设备名 | 在 `src/blog-repo.ts` 发布落盘前增加确定性正则隐私扫描与白名单 URL 核对门禁 |
| T-12 | `memory` | **记忆写入全局清洗**：所有来源写入 `memories` 表时统一拦截噪声前缀（`auto-consolidated`/`梦境`/`任务经验`）与敏感凭据 | 未来新增记忆写入路径时绕过 `distiller.ts` 局部清洗 | 将清洗与脱敏逻辑统一收口到 `src/store/memory-store.ts` 的 `saveMemoryAsync` 入口 |

---

## 四、保留在 System Prompt 的核心职责（不适合纯代码替代）

以下规则属于语义理解、人格表达与价值判断，继续留在 `src/agent/prompts.ts` 中并保持精炼高信噪比：

1. **核心人格与沟通风格**：F.R.I.D.A.Y. 身份认知、称呼“老板”、日常聊天用自然段落（拒绝 `---`/粗体小节/一二三清单）、任务交付用清晰结构、有明确立场不甩菜单、只在高危/不可逆分岔时请示。
2. **自然派单响应**：不再强制僵硬话术，按上下文与渠道自然回复一句简短确认（如已安排后台查什么/改什么），同时如果有附带问题先答 1–2 句。
3. **语义级工具路由**：区分直接回答 / `run_plugin` / `manage_timer` / `start_work` / `manage_note` / `manage_diary` / `manage_blog` / `manage_weibo` / `search_memory` / `save_memory`。
4. **潜意识洞察自然融入**：仅在 `CHAT.subconscious.pendingInsight` 存在时自然带一句，不机械播报“潜意识报告”。
5. **专职副角色内容判断**：`observer`（微博筛选与反 AI-slop 锐评）、`blogger`（圆桌写作与论证纪律）、`dreamer`（NREM/REM 联想与第一人称日记）、`distiller`（四类高价值长期记忆价值门禁）。
