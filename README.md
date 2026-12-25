# AI 课堂 · AI Class

专为 **DSH Go（手机 App）** 打造的原生 AI 私人家教插件：不用黑板，用原生面板、`dsh-ui` 卡片与对话交互完成从「导入教材 → 排课精讲 → 随堂练习 → 错题复习 → 出卷与记忆卡片」的完整学习闭环。

## 功能亮点

- **原生「AI 课堂 · 私人教师」会话预设**：按「直觉 → 精确 → 例题 → 小测」四步讲解，自动输出原生 `dsh-ui` 卡片（思维导图、对比、小测选项、进度等）。
- **教材变课程**：导入 PDF / Word(DOCX) / PPT(PPTX) / EPUB / Markdown / HTML / TXT 等文件（最大 8 MB），自动识别章节拆成课程课时，支持教材目录查漏、一键补齐未排章节。
- **三级课程结构**：课程列表 → 课程详情（学前摸底、一页纸速查表、整课导图、按课出卷）→ 课时精学（带教材原文讲解、打比方/举例/简单点/讲深点换讲法、针对本课练习、进度同步）。
- **试卷库与错题本**：按教材当前进度或课程范围一键出卷，自动存档试卷与批改结果；长按回复即可「收进错题本」或「存为课堂笔记」，按 1/2/4/7/15 天间隔重复复习。
- **记忆导图与记忆故事**：学完收尾时可自动生成思维导图或故事记忆（默认关闭，可在设置里按需开启，绝不自动发送）。
- **自由胶囊开关与状态条控制**：内置「胶囊开关」面板设置，可在 4 个功能胶囊中自由选最多 2 个放到输入框上方；支持一键隐藏上方状态条通知。
- **单次点击学习画像**：随时一键复制你的学习目标、进度、薄弱点画像，粘贴给老师因材施教。

## 安装

### 方式一：从 DSH Go 插件市场安装（推荐）
打开 App **设置 → 插件 → 插件市场**，搜索 **AI 课堂**，点击安装到本机即可。

### 方式二：从 npm 手动安装
```bash
dsh plugin --profile web add <npm包名>
```
安装后在 App 的「引擎」页重启一次引擎。

## 使用提示

1. 新建对话时选择预设 **「AI 课堂 · 私人教师」**。
2. 打开「AI 课堂」首页 → **课程** → **导入教材建课**，选一本教材即可自动生成课程大纲。
3. 在 **设置** 页签里可以开关「记忆导图」「记忆故事」和「胶囊开关」（最多同时开启 2 个输入框胶囊）。
4. 教材存储在本地插件私有空间（分片存储，删除教材自动清理），不会上传教材文件到第三方服务器；调用模型讲解时会按需截取相关章节片段发给当前对话模型。

## English

**AI Class** is a native tutor plugin for **DSH Go** (Android / mobile app). It turns PDF, Word, PowerPoint, EPUB and Markdown textbooks into structured courses inside native mobile panels—no whiteboard required.

- **Textbook to Course**: Auto-split chapters into lessons, track progress, detect unscheduled chapters, and generate a course outline.
- **Three-level Course View**: Course list → Course hub (placement quiz, cheat sheet, course mind map, exam paper) → Lesson studio (teach with textbook excerpts, switch explanation style, targeted practice).
- **Exam & Review**: One-tap exam papers scoped to your current progress, auto-archived papers and grading, spaced-repetition mistake book and flashcards.
- **Optional Memory Aids**: Opt-in mind maps and memory stories after finishing a topic (off by default).
- **Configurable Composer Capsules**: Choose up to 2 capsules from 4 features in the in-plugin Settings tab.

## License

MIT
