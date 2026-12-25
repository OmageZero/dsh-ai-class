# AI 课堂 · 维护说明（给后续 AI）

这是一个 **dsh-go 手机原生插件**，不是网页 Cordis 插件。目录在
`$DSH_HOME/dsh-go/plugins/local-ai-class/`，安装用
`dsh plugin --profile web add <目录>`。改 `lib/` 后需在 App「引擎」页重启引擎。

## 文件分工

| 文件 | 作用 |
| --- | --- |
| `package.json` | `dshGo` 清单：胶囊 / 菜单 / 状态条 / 4 个面板 / 4 个斜杠命令 / 2 个对话操作 / 文件导入；依赖声明 |
| `cordis.patch.yml` | 加载主入口，并注册会话预设「AI 课堂 · 私人教师」（人设、工具、输出格式） |
| `lib/index.js` | Host 半侧全部逻辑：面板视图、数据处理、点按效果、生命周期钩子、发送前拦截 |
| `lib/book-parse.mjs` | 教材解析与章节切分，纯模块，可单独测试 |
| `node_modules/` | 精简后的 npm 依赖（约 20 MB）；`pdfjs-dist` 只保留 `legacy/build`，`@napi-rs/canvas` 已裁掉 |

## 硬性约束

1. `ctx.dshGo.storage` 单插件 1 MiB、**单值 64 KiB**、单作用域 256 键。教材正文必须按
   `CHUNK_BYTES = 48_000` 分片存独立键；删教材要同步删分片，否则会撞配额。
2. 新增主状态字段时，同时改 `blank()`、`normalize()`（兼容旧数据）和导出逻辑。
3. 所有 `insert` 只填输入框、**绝不自动发送**；`pickFile` / `attach` / `hostRoot` 等能力效果
   必须来自用户显式点按，且 `requires` 要与清单 `capabilities` 一致。
4. 原生 `turn.completed` 事件只带 `scope / reason / usage`，**不含回复正文**。
   教材进度识别、试卷存档、教学完成判定都依赖发送前 `onBeforeSend` 记录用户输入 +
   事件时机推断，不要假设能直接读到助手回复。
5. 「学完生成记忆导图」「学完生成记忆故事」「状态条通知横幅」三个开关放在插件首页
   `class-home` 的独立「设置」页签里（`toggleMindmap` / `toggleStory` / `toggleStripNotice`），
   **不要**放回全局 `settings.items`。导图和故事默认 `off`，都关闭时 `onBeforeSend` 直接放行，
   不额外消耗 token；`settings.stripNotice` 默认 `true`，为 `false` 时状态条 `emit(null)` 隐藏。
   输入框胶囊由「胶囊开关」折叠框（`capsuleToggle`）控制，候选 4 个 id：`cap-profile`（学习画像）、
   `cap-quiz`（随堂测，静态 effect）、`cap-mindmap`（记忆导图）、`cap-story`（记忆故事）。
   最多同时开启 2 个（超出时弹 `capsuleFullToast` 并保持关闭）；切换后延迟 2.5 秒防抖改写
   `package.json` 的 `composer.actions`，切勿在点击回调里立即同步改写清单（会使当前回调被桥接拒收）。
6. 视图遵循 `dsh-go-plugin` 技能的 v2 schema；面板上限 32 KiB / 120 节点，
   每插件最多 4 个面板、4 个斜杠命令、2 个胶囊、2 个菜单项。

## 自查与验证

```sh
node ~/.dsh/skills/dsh-go-plugin/kit/bin/check.mjs . --load
node --check lib/index.js && node --check lib/book-parse.mjs
```

检查器应输出「原生界面能显示」与「已加载宿主半侧」，退出码 0；
样式对比度校正提示属于正常信息，不是错误。解析模块可用临时生成的
PDF/DOCX/PPTX/EPUB 直接调用 `extractBook()` 验证。

## 常见改动入口

- 加教学动作：`package.json` → `composer.actions` 或 `composer.commands`，再在 `lib/index.js`
  末尾 `api.on('<id>', ...)` 注册处理器。
- 学习画像是**单次点击功能**（`quickProfile()`），入口在首页按钮和对话详情「信息」菜单
  `session-profile`；只复制画像或填提示词，**不要把它做成面板或跳转二级页**。
- 加面板字段：`api.panel('<id>')` 的 `view`（组件树）、`data`（`emit` 推送）、`actions`（点按）。
- **课程层级与教材分工**（重要，勿改回旧结构）：
  - 导入教材和自动排课都在「课程与课时」面板 `class-lessons`；原「教材与试卷」面板 `class-books`
    已改为**「试卷库」**（一键按教材/课程出卷、复制已存试卷、导出），不要再把教材列表放回试卷库。
  - `class-lessons` 通过内存变量 `courseNav`（`mode: list | course | lesson`）在单个面板内实现
    三级视图：`课程列表 → 课程详情（含摸底、速查表、查漏补齐）→ 课时精学（带教材原文、换讲法、再练一次）`。
    切换层级返回 `{ refresh: true }` 重拉视图，未返回数组中的 `refresh` 不要写成旧面板名 `class-books`。
  - `courses[].bookId` 关联教材，`lessons[].bookChapterIndex`（-1 表示手动添加、不关联章节）关联教材章节；
    课时「标记已学」会同步推进教材 `done/chapterIndex`；点「再练一次」**不应**把课时直接标为已学。
- 改教材格式支持：`lib/book-parse.mjs` 的 `extractBook()`，并同步 `files.actions[].extensions`。
- 改教学提示词：`cordis.patch.yml` 的 `persona.prefix` 与 `lib/index.js` 的 `W` 文案表。
