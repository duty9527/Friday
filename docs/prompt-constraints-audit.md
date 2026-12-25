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

## 三、T-01 ~ T-12 已全面工程化下沉到业务侧的确定性护栏

> **已完成**：以下 12 项原先仅靠 Prompt 软约束的条目已全部落地为确定性业务代码门禁，并在 `test/business-guardrails.test.ts` 中覆盖回归验证，`src/agent/prompts.ts` 同步完成去冗余精简：

| 编号 | 所属角色 | 原 Prompt 约束 | 现已落地的业务侧确定性护栏 |
| --- | --- | --- | --- |
| T-01 | `router` | **微信表情标签白名单与频率限制** | [src/reply-filter.ts](../src/reply-filter.ts)（`enforceChannelReplyHygiene`）+ [src/coordinator.ts](../src/coordinator.ts)（`publicText`）：全局过滤 `😊`/`[微笑]`/`[呲牙]`/`[狗头]`/`[斜眼笑]`/`[笑哭]`；仅 `wechat` 普通聊天保留白名单且上限 ≤1 个（代码块豁免），其余渠道、派单及 `WORKER_*` 回合强制清零 |
| T-02 | `router` | **Bot 表情与贴纸限制** | [src/reply-filter.ts](../src/reply-filter.ts)（`enforceChannelReplyHygiene`）：`local` 普通聊天限 ≤1 个 `[bot:...]`、`wechat` 普通聊天限 ≤1 个 `[[sticker:...]]`，语音/派单/`WORKER_*`/其他 IM 通道确定性剥离 |
| T-03 | `router` | **小爱语音格式与控制标记硬约束** | [src/reply-filter.ts](../src/reply-filter.ts)（`enforceChannelReplyHygiene`）+ [src/xiaoai/utterance-utils.ts](../src/xiaoai/utterance-utils.ts)（`stripXiaoaiDialogDirective`）：剥离 Markdown/代码块/URL、归一化 `[END]`/`[[ END ]]`/`【END】`/`【【LISTEN】】` 等错写、两者同现时强制 `[[LISTEN]]` 优先、多行超长报告自动折叠为简短口语摘要并追问切换文字端 |
| T-04 | `router` | **小爱执行慢动作/写操作前先播报短口语 `ack`** | [src/view.ts](../src/view.ts) & [src/plugin.ts](../src/plugin.ts)（`PluginActionSpec` 支持 `slow`/`mutating`/`defaultAck`）+ [src/xiaoai/action-ack.ts](../src/xiaoai/action-ack.ts)（补齐 `printer`/`ninebot`/`laifen`/`cs80-face` 默认回执与元数据优先策略）+ [src/orchestrator/router-tools.ts](../src/orchestrator/router-tools.ts) |
| T-05 | `router` | **摄像头视觉 PTZ 调优单回合上限 3–4 次** | [src/orchestrator/router-tools.ts](../src/orchestrator/router-tools.ts)（`CAMERA_VISUAL_TUNING_ACTIONS`、`MAX_CAMERA_VISUAL_ATTEMPTS_PER_TURN = 4`、`RouterTurnScope.cameraVisualAttempts`）：超过 4 次直接拦截硬件调用并返回结构化上限提示，防止死循环 |
| T-06 | `router` | **承诺发微信/Telegram 前须先 `switch_channel`** | [src/orchestrator/router-tools.ts](../src/orchestrator/router-tools.ts) & [src/coordinator.ts](../src/coordinator.ts)：`start_work`/`continue_work` 原生支持可选 `deliverChannel`/`deliverTarget`；且 `switch_channel` 自动回溯同步本回合已创建任务（`turn.createdTaskIds`）的持久化 `origin` 与在途 `run.deliveryOrigin`，彻底消除工具调用顺序隐患 |
| T-07 | `router` | **IM 文档生成后同回合自动 `send_file`** | [src/orchestrator/delivery-check.ts](../src/orchestrator/delivery-check.ts) & [src/coordinator.ts](../src/coordinator.ts)：机检自动扫描任务窗口内写入 `wechat-files` 的新增/修改文件并结构化透出到 `WORKER_REPORT.stagedAttachments`（以及 `machineCheck.stagedAttachments`），Router 无需猜文件名 |
| T-08 | `router` | **严禁未调工具却空头承诺后台派单** | [src/reply-filter.ts](../src/reply-filter.ts)（`detectUnbackedWorkPromise`）+ [src/coordinator.ts](../src/coordinator.ts)：无工具调用回合若回复命中空头派单话术，直接拦截假回复并注入 `HOST_CORRECTION` 强制原地重跑 1 轮（促使模型真正调工具或如实回答）；若重跑后仍虚构派单，则替换为诚实兜底回复并记录告警，绝不向老板发空头承诺 |
| T-09 | `worker` | **修改 Friday 自身仓库后的脏工作区提醒** | [src/orchestrator/delivery-check.ts](../src/orchestrator/delivery-check.ts) + [src/view.ts](../src/view.ts)：机检自动识别 `package.json` 为 `friday` 的自身仓库并采集未提交改动，结构化填充 `isFridayRepo` 与 `dirtyRepoNotice` 随报告上报 |
| T-10 | `worker` | **构建/类型检查/测试命令禁传过短 `timeout`** | [src/agent/sdk-runtime.ts](../src/agent/sdk-runtime.ts)（`normalizeBashToolArgs`）：对 `npm run build/test/check/typecheck/ci`、`tsc`、`vite build`、`tsx --test`、`pytest`、`cargo`、`go test`、`gradle`、`mvn` 自动丢弃 `<120s` 的短超时参数，兜底复用宿主 300s 默认超时 |
| T-11 | `blogger` | **公开发博隐私脱敏与外链来源红线** | [src/orchestrator/agent-blog.ts](../src/orchestrator/agent-blog.ts) + [src/blog-repo.ts](../src/blog-repo.ts)（两层闭环）：发稿前预检命中 API Key/Bearer/私钥/手机号/个人邮箱/私网 IP/个人路径时，自动将草稿打回主笔模型做 1 轮自然匿名改写并记录脱敏后的 `privacy_revision` 轨迹（不含原始敏感值）；若改写后仍不合规，底层 `writeCommitAndPushPost` 触发 `BlogPublishGuardError` 终极熔断保住公开 git 历史；未核实外链自动降级纯文本 |
| T-12 | `memory` | **记忆写入全局清洗与脱敏统一收口** | [src/store/memory-store.ts](../src/store/memory-store.ts)（`sanitizeMemoryWriteFields`，挂入 `MemoryStore.saveMemory`）：所有写入统一脱敏原始凭据（`sk-*`/`AIza*`/`ghp_*`/`Bearer`/`bot*`/`api_key|password|token|cookie|secret=...`）；自动化/Router 写入统一剥离噪声主题前缀与禁用标签（保留历史人工/测试 stub 兼容） |

---

## 四、保留在 System Prompt 的核心职责（不适合纯代码替代）

以下规则属于语义理解、人格表达与价值判断，继续留在 `src/agent/prompts.ts` 中并保持精炼高信噪比：

1. **核心人格与沟通风格**：F.R.I.D.A.Y. 身份认知、称呼“老板”、日常聊天用自然段落（拒绝 `---`/粗体小节/一二三清单）、任务交付用清晰结构、有明确立场不甩菜单、只在高危/不可逆分岔时请示。
2. **自然派单响应**：不再强制僵硬话术，按上下文与渠道自然回复一句简短确认（如已安排后台查什么/改什么），同时如果有附带问题先答 1–2 句。
3. **语义级工具路由**：区分直接回答 / `run_plugin` / `manage_timer` / `start_work` / `manage_note` / `manage_diary` / `manage_blog` / `manage_weibo` / `search_memory` / `save_memory`。
4. **潜意识洞察自然融入**：仅在 `CHAT.subconscious.pendingInsight` 存在时自然带一句，不机械播报“潜意识报告”。
5. **专职副角色内容判断**：`observer`（微博筛选与反 AI-slop 锐评）、`blogger`（圆桌写作与论证纪律）、`dreamer`（NREM/REM 联想与第一人称日记）、`distiller`（四类高价值长期记忆价值门禁）。
