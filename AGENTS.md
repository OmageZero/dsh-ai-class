# AI 课堂 · 维护说明（给后续 AI）

这是一个 **dsh-go 手机原生插件**，不是网页 Cordis 插件。目录在
`$DSH_HOME/dsh-go/plugins/local-ai-class/`，安装用
`dsh plugin --profile web add <目录>`。改 `lib/` 后需在 App「引擎」页重启引擎才会生效。

## 文件分工

| 文件 | 作用 |
| --- | --- |
| `package.json` | `dshGo` 清单：胶囊 / 菜单 / 状态条 / 4 个面板 / 4 个斜杠命令 / 2 个对话操作 / 文件导入；依赖声明 |
| `cordis.patch.yml` | 加载主入口，并注册会话预设「AI 课堂 · 私人教师」（人设、工具、输出格式） |
| `lib/index.js` | Host 半侧全部逻辑：面板视图、数据处理、点按效果、生命周期钩子、发送前拦截、后台导入队列 |
| `lib/book-parse.mjs` | 教材解析（PDF 独立 worker 线程 + 超时/内存保护）与章节切分，纯模块可单测 |
| `tests/run-tests.mjs` | 自带隔离回归测试（内存 storage + `AI_CLASS_TEST_PKG_JSON` 重定向清单），运行：`node tests/run-tests.mjs` |
| `node_modules/` | 精简后的 npm 依赖；`pdfjs-dist` 只保留 `legacy/build`，`@napi-rs/canvas` 已裁掉 |

## 硬性约束（已对照桥接源码 `/opt/dsh-go/dsh-go-bridge/lib/native/` 核实）

0. **桥接硬契约（勿违反）**：
   - 所有 action/handler 无效果时返回 `null`（或 `undefined`），**不要返回 `{}`**（`expand({})` 找不到简写键会判 `bad-effect` 违规）。
   - 熔断阈值：桥接 `LIMITS.violationsToDegrade = 5`，指**连续 5 次**违规（中间有一次 `core.success` 就会清零 `consecutive`），旧文档写的「累计 3 次」不准确，但同样绝不能故意违规。
   - 普通 action 与文件选择回调硬超时都是 **3 秒**（`handlerTimeoutMs = 3000`）。文件选择回调内**只读字节**（`readPickedFile`）后立即返回 `{ toast }`；解析放到后台 `setTimeout`（通过 `scheduleBg` 管理，卸载时统一 `clearTimeout`）。文件回调禁止返回 `open`/`insert`/`pending`/`attach`（只允许 `toast`/`patch`/`refresh`）。
   - 面板发起的 `pickFile` 回调 `action: 'xxx'` **必须同时注册在该面板自身的 `actions['xxx']` 里**。
   - 文件选择器 `maxFiles` 上限 4（`FILE_LIMITS.count = 4`），单文件 8 MiB；**同一个 stream 连接同时只能进行一个文件选择**（桥接 `requests` 检查：`[...this.requests.values()].some(e => e.conn === conn)` 会拒第二个并发选择器）。
   - `onEvent('turn.completed')` 是只读通知（payload 只有 `scope/reason/usage`），返回值不会执行，**不含助手回复正文**。
   - 存储配额：单插件总配额 **1 MiB（含 sessions 子目录文件）**、单值 **64 KiB（65536 UTF-8 字节）**、每作用域 **256 键**。
     - 主状态 `state/v1`（必须控制在 60 KB 以内）只放元数据与 200 字预览；正文按 **`CHUNK_BYTES = 16000` UTF-8 字节**分片存 `book/<id>/<i>/<k>`。
     - 教材预算：单本 `MAX_BOOK_BYTES = 160 KB`、全部教材 `ALL_BOOKS_BYTES = 480 KB`、分片总键预算 `BOOK_CHUNK_BUDGET = 200`。
     - 试卷正文存 `paper/<id>`（单份最大 32 KB UTF-8，最多 12 个键；超 12 个时按 `st.papers` 里的 `at` 时间戳淘汰最老试卷正文，**绝不动教材分片**）。
     - **绝不自动删除用户旧教材**来腾空间；空间满时提示用户，并在课程详情页提供「删除关联教材」入口（保留课程与课时，解除教材关联并清理分片与关联试卷正文）。
1. **状态读写并发纪律（重要）**：
   - 所有主状态修改必须走 `mutate(fn)`：`mutate` 内部通过 `writeChain` 串行队列执行 `readFresh() → fn(state) → persist(state)`。
   - **`mutate(fn)` 的 `fn` 必须同步、内部绝不能再调 `mutate` 或 `await` 其他耗时操作**，否则会造成队列死锁或重复写盘。
   - 添加教材 `addBook` 内部把「预算检查 + 写分片 + 写主状态」放在同一个 `writeChain` 任务里原子完成；批量/并发导入互不覆盖。
   - `persist` 失败（超配额、写盘异常）返回 `false`，handler 必须返回 `failSaveToast(event)`（「保存失败，存储空间不足」），**绝不谎报「已保存」**。
   - `normalize(raw)` 必须保留所有字段（`courses/lessons/wrongs/cards/schedule/books/papers/blocks/outcome/profile/settings`）并做类型保护，**严禁把存储里非字符串字段原样塞进视图绑定**。
2. **面板数据刷新机制**：
   - 桥接 `refresh` 效果只重拉 `view()`，**不重跑 `data()`**；`view()` 与 `data()` 依赖的 `courseNav` 必须在 `action` 内先改、然后同时 `notifyPanel('class-lessons')` 并返回 `{ refresh: true }`。
   - `notifyPanel` 会触发所有在线 tick 重新 `emit`（同时刷新状态条）；所有 `emit` 走 `emitSafe` 兜底，防止 `data()` 超过桥接 **32 KiB** 上限（`LIMITS.dataBytes`）触发违规。
   - `toggle` 开关切换后返回 `{ type: 'patch', id: 'class-home', data: { 对应字段: next } }` 直推新值。注意：桥接 `patchFeed` 只合并到 `feed.scopeKey === scope.key` 的 feed（同会话 scope 精确匹配），不能跨会话广播 `patch`。
3. **三层课程导航 `courseNav`（按 scope 隔离）**：
   - `courseNavMap` 以 `sessionId`（无 `sessionId` 时用 `__global__`）为键隔离，不再全局共享单例；最多缓存 32 个 scope。
   - 视图里的课时按钮用 `args: { $: 'data.lessonArgs' }` 带上明确 `{ id }`；`resolveCourseId`/`resolveLessonId` 优先读 `event.value.id`，再回退该 scope 的 `nav.courseId`/`nav.lessonId`。
   - `course` / `lesson` 实体已被删除时，`data()` 会校验存在性并自动回退到有效课程或课程列表，不会卡在空白页。
4. **「胶囊开关」与状态条横幅改写 `package.json`**：
   - 两者共用同一个 2.5 秒防抖定时器（`scheduleManifestSync`），**一次原子写入同时合并胶囊和状态条变更**（避免后写的把先改的覆盖回旧值）。
   - 写入方式：先写同目录隐藏 `.tmp` 文件再 `renameSync`（原子替换），且只在内容确实变化时才写盘。
   - 改 `package.json` 会改变 `stamp = mtimeMs:size`，触发桥接清单刷新（在线 feed 会经历 `stale`/`not-found` 后由 App 重订阅），属正常链路，不要在一次回调中多次改写。
   - **测试红线**：代码支持环境变量 `AI_CLASS_TEST_PKG_JSON` 覆盖清单路径，测试务必设置它指向临时副本，禁止对真实 `package.json` 跑开关测试。
5. **设置与文案**：
   - 「记忆导图」「记忆故事」「状态条通知横幅」开关在 `class-home` 的「设置」页签里；全局 `settings.items` 只放一个 `kind: 'panel'` 的 `ai-class-entry`。
   - 导图和故事默认 `off`，都关闭时 `onBeforeSend` 直接 `{ allow: true }` 放行。开启后学完收尾只通过状态条短暂提示（`outcomeReadyTip`），不自动 insert、不自动发送。
   - `settings.interactiveQuiz`（「弹出互动题卡」，默认 `true`）控制 `quizPrompt`/`practiceTopic`/`paperPrompt`/`assessPrompt` 等是否附带 `quizRuleText()`：
     - 胶囊 `cap-quiz` 与命令 `cmd-quiz` 都走 `buildQuizPrompt`（非静态 `/class-quiz` 文本，避免 App 直接当普通消息发给模型而绕过互动题卡规则），会自动带上用户输入框 `draft` 作为出题主题。
     - 开启（默认）：要求模型用 dsh-ui **v:2 `quiz` 卡片**（手机当场判对错，答案写进 `answer`、解析写进 `explain`，正文不暴露答案）+ 回复末尾放 `options` 卡（点一下发回 `[dsh-ui reply]` 继续互动，带 `freetext` 可自由作答）。
     - 关闭：恢复纯文字出题、用户文字作答后老师批改。
     - `onBeforeSend` 识别 `[dsh-ui reply]` 开头的消息并计入 `teaching` 互动轮次（不重置教学状态）。
   - `settings.classMode`（「课时直达上课模式」，默认 `true`）控制课程面板教学动作（精讲、练习、摸底、速查表、整课导图、综合练习、按本课出卷）：
     - **为什么不能只在原会话 insert 提示词**：DSH 会话预设一旦开过聊就锁定（`agent-preset/locked`），普通会话默认人设不受预设 `ai-class` 约束。
     - **实现**：通过宿主官方服务 `ctx.get('sessionController')`（`.create({ agentPreset: 'ai-class' })` / `.prompt({ sessionId, requestId, content:[{type:'text',text}], mode:'queue' })` / `.rename`）为每门课程创建并复用一个绑定 `ai-class` 预设的专属课堂会话，映射存在主状态 `courseClass[courseId] = sessionId`，随后返回 `{ type: 'open', page: 'session', params: { sessionId } }` 直接跳进课堂并自动开讲（无需用户再点发送）。
     - 首条开讲消息附带 `buildClassBriefing`（课程名、课时大纲、教材进度、薄弱错题参考）帮助专属课堂建立全局坐标；同课后续动作只发指令正文。
     - 课程详情页提供「进入课堂会话」(`openClassSession`) 与「重开新课堂」(`restartClassSession` forceNew 新建)。
     - **降级保护**：宿主无 `sessionController`、预设未注册、创建/投递失败或 `classMode` 被关闭时，自动回退为 `{ insert }` 填入当前输入框；已删除的旧课堂会话若投递失败会自动重建一次。
   - 插件卸载时通过 `ctx.effect` 注册的 `cleanupAll` 清理清单定时器、后台导入定时器、状态条提示定时器，并将 `disposed = true` 阻止后台任务继续写数据。
6. 视图遵循 `dsh-go-plugin` 技能的 v2 schema；面板按钮不要写 `style: 'primary'`（检查器会提示「此样式由 App 保留，已忽略」）。上限：每插件 4 个面板、4 个斜杠命令、2 个胶囊、2 个菜单项、2 个 `session.actions`。
   - 表单提交 `event.value` 受桥接 **`invokeValueBytes = 4096`（4 KiB）** 硬限制！`textField` 必须有合理 `maxLength`（如粘贴教材正文 `maxLength: 900`，900 个汉字 UTF-8 约 2.7 KB，安全低于 4 KiB）；更长教材引导用文件导入。

## 教材解析边界（`lib/book-parse.mjs`）

- `pdf()` 在独立 `worker_threads.Worker` 内运行 pdfjs（`resourceLimits` 堆内存上限、20 秒超时后 `terminate()`、`isEvalSupported: false`、禁用网络 fetch 和 `@napi-rs/canvas`、遇到密码保护立即销毁不挂起），不再污染主进程全局 `console.warn`。
- 若本机存在 `/opt/dsh-go/dsh-go-bridge/node_modules/pdfjs-dist`（含 `cmaps/` 与 `standard_fonts/`），worker 会自动传入 `CMapReaderFactory` / `StandardFontDataFactory` 读取本地 `.bcmap` 资源。
- EPUB 按 OPF `manifest + spine` 解析（属性名/值顺序任意可识别，含相对路径归一化），docx/pptx/epub zip 解压有单文件与总字节预算防 zip 炸弹；`pythonFallback` 限时强杀子进程并清理临时文件。
- 解析总超时 20 秒；扫描版 PDF / 纯图片无文字层返回空串，由上层提示「没读出文字，可能是扫描版 PDF 或加密文档」。

## 自查与回归测试

```sh
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load --lang zh
node --check lib/index.js && node --check lib/book-parse.mjs
node tests/run-tests.mjs
```

检查器应退出码 0、无「错误」；颜色对比度校正提示以及 `cap-profile`/`cap-story` 未在当前清单显示的提示属正常提示。
`tests/run-tests.mjs` 会自动隔离 storage 与 `package.json` 副本，并在最后校验真实 `package.json` 和用户 `global.json` 指纹未变。
