/**
 * AI 课堂 · dsh-go 原生学习插件（v0.5.0，专属课堂会话 + 原生互动题卡）。
 *
 * 架构速览（给后续维护者）：
 * - package.json 的 "dshGo" 清单声明胶囊（最多 2 个显示）、菜单、状态条、4 个面板、
 *   4 个斜杠命令、1 个全局设置跳转入口（settings.items kind=panel）、文件导入动作。
 *   App 只画声明和 JSON 视图，不执行本文件。
 * - cordis.patch.yml 注册会话预设「AI 课堂 · 私人教师」，规定教学风格与 dsh-ui 卡片格式。
 * - lib/book-parse.mjs 负责把 PDF/Word/PPT/EPUB/HTML/MD 等教材转成纯文本并切分章节。
 * - 本文件是 Host 半侧：所有逻辑写在 ctx.inject(['dshGo'], ...) 内，处理点按、推数据、
 *   订阅生命周期事件与发送前拦截。
 *
 * 存储约束（务必遵守）：
 * - ctx.dshGo.storage 单插件总配额 1 MiB，单值上限 64 KiB，单作用域最多 256 个键。
 * - 因此主状态 state/v1 只存元数据与短预览（<64KB），教材正文按 UTF-8 字节 16000 分片存
 *   book/<id>/<i>/<k>（注意中文 1 字=3 字节，严禁按字符数切 48000！），试卷正文存 paper/<id>，
 *   删除教材时必须同步清理对应分片。修改 package.json 会改变桥接 stamp，触发后需重启引擎对齐。
 * - 所有效果里的 insert 只填入输入框，绝不自动发送。
 */
import { readFileSync as fsRead, renameSync as fsRename, writeFileSync as fsWrite } from 'node:fs'
import { dirname as pathDirname, join as pathJoin } from 'node:path'
import { fileURLToPath } from 'node:url'

export const name = 'local-ai-class'

// 教材解析与章节切分是纯函数模块，与插件宿主解耦，方便单独测试。
const { extractBook, splitChapters } = await import('./book-parse.mjs')

// 复习间隔为 1 天；以下常量共同控制内存与存储占用上限。
const DAY = 86_400_000
const GLOBAL_KEY = 'state/v1'
const SESSION_KEY = 'notes/v1'
const MAX_STRIP = 24
// 存储单值上限 65536 字节（UTF-8），中文 1 字=3 字节；每片控制在 16000 字节 UTF-8，远低于上限。
const CHUNK_BYTES = 16_000
// 单本教材正文 UTF-8 总字节预算上限（动态取剩余全局预算），防止单本吃光空间。
const MAX_BOOK_BYTES = 160_000
// 所有教材分片总字节预算（8 本共享）与分片键数预算，保证 global.json 永远不会超过 1 MiB / 256 键
const ALL_BOOKS_BYTES = 480_000
const BOOK_CHUNK_BUDGET = 200
const PAPER_BODY_BUDGET = 150_000
const MAX_CHAPTERS = 120
const MAX_BOOKS = 8
const COURSE_TITLE_MAX = 30
// 单次 invoke value 上限 4 KiB（桥接硬限制），超过会导致表单提交被 413 拒收
const INVOKE_VALUE_BYTES = 4096
const MAX_IMPORT_TASKS = 6
const IMPORT_STALE_MS = 45_000

// 中英文案表：所有面向用户的短文案集中在此，视图与效果只通过 T(event).key 取用。
const W = {
  zh: {
    noTitle: '先填一个课程标题',
    noTopic: '先写要讲或要考的内容',
    noContent: '没有可保存的内容',
    saved: '已保存',
    added: '已加入',
    removed: '已移除',
    exported: '课堂记录已复制',
    nothingExport: '还没有课堂记录',
    noBook: '还没有导入教材',
    bookTooLarge: '教材太大，请选 8 MB 以内的纯文本、Markdown 或 HTML',
    bookReadFail: '读不到文件内容，请重新选择',
    bookImported: '教材已导入',
    bookEmpty: '没读出文字，可能是扫描版 PDF 或加密文档',
    bookPick: '导入教材',
    bookTitle: '教材标题',
    bookPaste: '粘贴教材正文',
    paperTitle: '一键生成试卷',
    paperPrompt: '请按下面指定的教材范围出一套完整试卷，分批做成可点选的原生题卡（不要一次甩纯文字卷子和答案）：',
    paperExport: '导出试卷',
    paperSaved: '试卷已存档',
    mindmapPrompt: '把刚才学到的内容整理成一张思维导图，用 ```dsh-ui 卡片输出：中心主题放 title，根 children 用 stack 分 3–5 个分支，每个分支列关键概念和公式，保持简洁。',
    storyPrompt: '用故事记忆法把刚才学到的内容编成一个简短、有画面感的故事，把关键概念和步骤串进情节里，最后用一行列出「情节 → 知识点」对照。',
    mindmapOff: '思维导图：关闭',
    mindmapOn: '思维导图：自动生成',
    storyOff: '记忆故事：关闭',
    storyOn: '记忆故事：自动生成',
    overviewTab: '概览',
    settingsTab: '设置',
    mindmapLabel: '记忆导图',
    storyLabel: '记忆故事',
    mindmapSub: '开启后，当你说「讲完了/懂了」等收尾语时，在状态条提醒生成导图（需开启状态条横幅）',
    storySub: '开启后，当你说「讲完了/懂了」等收尾语时，在状态条提醒生成故事（需开启状态条横幅）',
    capsuleGroup: '胶囊开关',
    capsuleHint: '最多同时开启 2 个胶囊；切换后约 3 秒生效，切回聊天页即可看到。',
    capsuleFullToast: '最多同时开启 2 个胶囊，请先关闭一个',
    capProfileLabel: '学习画像',
    capQuizLabel: '随堂测',
    capMindmapLabel: '记忆导图',
    capStoryLabel: '记忆故事',
    stripNoticeLabel: '状态条通知横幅',
    interactiveQuizLabel: '弹出互动题卡',
    interactiveQuizSub: '开启后老师优先用可点选、当场判分的小测卡出题；关闭则恢复纯文字出题作答',
    quizModeOn: '互动题卡：开启',
    quizModeOff: '互动题卡：已切换为文字作答',
    classModeLabel: '课时直达上课模式',
    classModeSub: '开启后从课程面板点「精讲/练习/摸底」会直接进入带「AI 课堂」专属预设的课堂会话并自动开讲（不再受当前聊天默认人设影响）',
    classModeOn: '已开启直达上课模式',
    classModeOff: '已改为在输入框填入提示词',
    enterClass: '进入课堂会话',
    restartClass: '重开新课堂',
    classBoundTip: '本课已有专属课堂会话（点精讲/练习会直接发到课堂里）',
    classUnboundTip: '点「开始精讲」将自动开启本课的专属课堂',
    openClassFailed: '课堂创建失败，已改为填入提示词',
    useClassroomPresetHint: '提示：新建对话选「AI 课堂 · 私人教师」预设；从下方课程点「开始精讲」也会自动进入专属课堂。',
    outcomeReadyTip: '学完啦！点这里生成导图/故事',
    paperLibTab: '试卷库',
    noLinkedChapter: '本课时未关联教材章节（自建课时或手动添加）',
    notStudied: '未学',
    stylePromptLabel: '没听懂？换一种讲法（填入输入框）',
    delCourse: '删除课程',
    tooManyBooks: '教材已达 8 本上限，请先删除不用的教材',
    bookSpaceFull: '教材存储空间不足，请先删除一本旧教材',
    truncatedTip: '（超长部分已截断）',
    noCourse: '先新建或选择一门课程',
    noMissing: '教材目录已全部排进课程',
    paperNone: '还没有试卷，点上方按钮一键生成',
    paperGradeHint: '作答后直接在对话里发给老师批改。平台限制拿不到回复正文，不会自动追加到下方记录；可在下方手动粘贴存档。',
    paperNotSaved: '这份试卷还没有正文记录（可用下方「粘贴存档」把试卷正文存进来）',
    teachPrompt: '请按「直觉 → 精确 → 例题 → 小测」详细讲解这一课。注意：例题只讲 1–2 道经典题并把题目写清楚，然后用原生 quiz 卡片出 2–3 道随堂小测让我当场点选作答，最后放一张 options 互动卡问我继续学什么：',
    restylePrompt: '请把刚才讲的这一课换个方式重讲：',
    goPapers: '出试卷',
    courseListTitle: '我的课程',
    newCourse: '新建课程',
    newCoursePh: '课程名称，例如：线性代数',
    importBook: '导入教材建课',
    pasteBuildCourse: '粘贴正文建课',
    pasteBuildSubmit: '粘贴建课',
    importBookHint: '导入一本教材会自动拆出章节排课；也可以手动新建课程。',
    openCourse: '进入 ›',
    backCourses: '← 课程列表',
    backCourse: '← 返回课程',
    lessonOutline: '课时大纲',
    mappedLesson: '已排进课时',
    fillChapters: '补齐未排章节',
    syncBookDone: '教材进度推进一节',
    assessCourse: '学前摸底',
    cheatSheet: '考前速查表',
    courseMindmap: '整课导图',
    practiceCourse: '综合练习',
    paperCourse: '按本课出卷',
    noCourseBook: '本课还没有关联教材，可在下方导入教材自动建课',
    teachLesson: '开始精讲（带原文）',
    styleAnalogy: '打比方',
    styleExample: '举例子',
    styleSimple: '讲简单点',
    styleDeep: '讲深一点',
    markDone: '标记已学',
    markUndo: '标为未学',
    courseLessonsUnit: '讲',
    paperLibHint: '在这里按教材进度或课程范围一键出卷，查看已存试卷与批改记录。导入教材、排课和教材进度已移到「课程」里。',
    paperPending: '待作答',
    paperDone: '已批改',
    viewPaper: '复制',
    newPaperByBook: '按教材出卷',
    copiedPaper: '试卷已复制，粘贴到对话即可作答',
    assessPrompt: '在正式排这门课之前，请用一张原生 quiz 卡片出 3 道由浅入深的选择题测一测我的基础（配 explain 解析），并在最后放一张 options 卡让我选「做完了 / 我不会请给提示 / 直接排课」：',
    cheatPrompt: '请把下面这门课的核心概念、公式、定理和最容易错的点整理成一张「一页纸速查表」，用 dsh-ui 卡片输出（keyValue 或 table 排版，控制在 4 KB 内）：',
    courseMindmapPrompt: '请把下面这门课整理成一张完整的知识思维导图（根 title 写课程名，children 按单元/模块分 stack 分支，每支列关键概念）：',
    chooseAfter: '学完想再要一份？',
    makeMindmap: '生成思维导图',
    makeStory: '生成记忆故事',
    read: '读到这里',
    continueRead: '继续学习',
    markRead: '标记已学',
    emptyCourse: '还没有课程',
    emptyWrong: '错题本是空的',
    emptyReview: '今天没有待复习的内容',
    aiClass: 'AI 课堂',
    course: '课程',
    lesson: '课时',
    wrong: '错题',
    note: '笔记',
    progress: '进度',
    today: '今日复习',
    due: '待复习',
    mastered: '已掌握',
    askPrompt: '想学什么？说清目标、当前基础与每周可用时间，我给你排一门课。',
    explainPrompt: '请按直觉、精确、例题三步讲透这个概念：',
    practiceTopic: '请针对这一课时出 3–5 道互动练习，优先用可当场判分的原生 quiz 卡片出题（选择题、判断题或能列出候选选项的填空题），把解析写进 explain：',
    quizPrompt: '现在给我出一份随堂互动小测：直接用可点选作答的原生 quiz 卡片出题（不要写纯文字选择题，也不要在正文里写答案）：',
    reviewPrompt: '按我的错题和复习计划，安排今天该练什么：',
    cardExplain: 'AI 课堂 · 分步讲解',
    cardReview: 'AI 课堂 · 今日复习',
    cardWrong: 'AI 课堂 · 错题订正',
    cardSummary: 'AI 课堂 · 学习画像',
    profileCopied: '画像已复制，可直接粘贴发给老师',
    profileSummary: '学习画像',
    profileHeader: '请根据以下我的学习画像因材施教（基础、目标、薄弱点与偏好）：',
    goal: '目标',
    level: '基础',
    key: '答案要点',
    fix: '正确思路',
    days: '天',
    del: '删除',
    cancel: '取消',
    practice: '再练一次',
    addLesson: '加一讲',
    confirmAdd: '添加',
    unlinkBookLabel: '解除教材关联',
    targetPaperSelected: '追加到此试卷',
    selectTargetPaper: '设为追加目标',
    confirmCreate: '创建',
    pasteTipShort: '粘贴教材正文（长文建议用导入文件，最多 4 KB）',
    paperPasteLabel: '试卷/批改正文',
    paperManualHint: '先点下方列表选中要追加的试卷（不选则新建一份），粘贴正文后点保存。',
    lessonCountLabel: '课时 ',
    pasteTooLong: '正文太长超过单次提交上限，请改用「导入教材」选文件',
    lessonNotFound: '这一课已不存在或已被删除',
    delBookConfirm: '删除关联教材',
    delBookHint: '删除课程只移除课程和它的课时；想腾出教材存储空间请点下方删除关联教材。',
    confirmDelBook: '确认删除教材？正文分片和关联试卷会一并删除，课程与课时保留并解除教材关联。',
    paperSelectCourse: '选择出卷课程',
    paperSelectBook: '选择出卷教材',
    linkBook: '关联教材',
    selectBookPh: '选择关联教材',
    saveFailed: '保存失败，存储空间不足',
    backToList: '返回列表',
  },
  en: {
    noTitle: 'Enter a course title first',
    noTopic: 'Enter a topic first',
    noContent: 'Nothing to save',
    saved: 'Saved',
    added: 'Added',
    removed: 'Removed',
    exported: 'Class notes copied',
    nothingExport: 'No class notes yet',
    noBook: 'No textbooks yet',
    bookTooLarge: 'File too large; use text, Markdown or HTML under 8 MB',
    bookReadFail: 'Could not read the file; please select again',
    bookImported: 'Textbook imported',
    bookEmpty: 'No readable text; the PDF may be scanned or encrypted',
    bookPick: 'Import textbook',
    bookTitle: 'Title',
    bookPaste: 'Paste textbook text',
    paperTitle: 'Generate exam paper',
    paperPrompt: 'Create a full exam paper from the current textbook chapters (multiple choice, fill-in, short answer). Give the paper only, no answer key; grade after I answer:',
    paperExport: 'Export paper',
    paperSaved: 'Paper saved',
    mindmapPrompt: 'Summarize what was just learned as a mind map in a ```dsh-ui card: put the central topic in title, use 3–5 stack branches under children with key concepts and formulas, keep it concise.',
    storyPrompt: 'Turn what was just learned into a short vivid memory story, weaving every key concept and step into the plot; end with one line mapping "plot → concept".',
    mindmapOff: 'Mind map: off',
    mindmapOn: 'Mind map: auto',
    storyOff: 'Memory story: off',
    storyOn: 'Memory story: auto',
    overviewTab: 'Overview',
    settingsTab: 'Settings',
    mindmapLabel: 'Memory mind map',
    storyLabel: 'Memory story',
    mindmapSub: 'Auto-organize a mind map after a lesson wraps up',
    storySub: 'Auto-write a memory story after a lesson wraps up',
    capsuleGroup: 'Capsule switches',
    capsuleHint: 'Up to 2 capsules at once; takes effect in about 3 seconds.',
    capsuleFullToast: 'Max 2 capsules enabled. Turn one off first.',
    capProfileLabel: 'Learner profile',
    capQuizLabel: 'Quiz',
    capMindmapLabel: 'Memory mind map',
    capStoryLabel: 'Memory story',
    stripNoticeLabel: 'Status strip banner',
    interactiveQuizLabel: 'Interactive quiz cards',
    interactiveQuizSub: 'On: tutor uses tappable quiz cards with instant grading. Off: plain text questions.',
    quizModeOn: 'Interactive quiz on',
    quizModeOff: 'Switched to text quizzes',
    classModeLabel: 'Launch lessons in dedicated class',
    classModeSub: 'On: tapping Teach/Practice opens a dedicated AI Class preset session and starts teaching automatically.',
    classModeOn: 'Dedicated class mode on',
    classModeOff: 'Using prompt-to-input mode',
    enterClass: 'Open class session',
    restartClass: 'New class session',
    classBoundTip: 'This course has a dedicated class session (actions post directly there).',
    classUnboundTip: 'Tap Teach to start a dedicated class session for this course.',
    openClassFailed: 'Could not open class session; prompt placed in input instead',
    useClassroomPresetHint: 'Tip: pick the AI Class preset for new chats, or tap Teach inside Courses to auto-launch one.',
    outcomeReadyTip: 'Lesson done! Tap for recap',
    paperLibTab: 'Papers',
    noLinkedChapter: 'No textbook chapter linked to this lesson.',
    notStudied: 'To study',
    stylePromptLabel: 'Need another angle?',
    delCourse: 'Delete course',
    tooManyBooks: 'Up to 8 books; delete an old one first',
    bookSpaceFull: 'Storage full; delete an old textbook first',
    truncatedTip: ' (truncated)',
    noCourse: 'Create or pick a course first',
    noMissing: 'All chapters are already in this course',
    paperNone: 'No papers yet',
    paperGradeHint: 'Reply in chat with your answers; grading replies are appended automatically.',
    paperNotSaved: 'Paper text is not stored yet',
    teachPrompt: 'Teach me this lesson step by step (intuition, precision, examples, quick check): ',
    restylePrompt: 'Re-explain the lesson just now differently: ',
    goPapers: 'Papers',
    courseListTitle: 'Courses',
    newCourse: 'New course',
    newCoursePh: 'Course title',
    importBook: 'Import textbook',
    pasteBuildCourse: 'Paste text to build course',
    pasteBuildSubmit: 'Build from text',
    importBookHint: 'Importing a book creates lessons from its chapters automatically.',
    openCourse: 'Open ›',
    backCourses: '← Courses',
    backCourse: '← Back to course',
    lessonOutline: 'Lessons',
    mappedLesson: 'mapped',
    fillChapters: 'Add missing chapters',
    syncBookDone: 'Advance book one chapter',
    assessCourse: 'Placement quiz',
    cheatSheet: 'Cheat sheet',
    courseMindmap: 'Course mind map',
    practiceCourse: 'Mixed practice',
    paperCourse: 'Exam for course',
    noCourseBook: 'No textbook linked yet. Import one below to build a course.',
    teachLesson: 'Teach this lesson',
    styleAnalogy: 'Analogy',
    styleExample: 'Examples',
    styleSimple: 'Simpler',
    styleDeep: 'Deeper',
    markDone: 'Mark done',
    markUndo: 'Mark undone',
    courseLessonsUnit: 'lessons',
    paperLibHint: 'Generate exam papers by book or course and review saved papers here. Textbook import lives in Courses.',
    paperPending: 'To do',
    paperDone: 'Graded',
    viewPaper: 'Copy',
    newPaperByBook: 'Exam by book',
    copiedPaper: 'Paper copied; paste into chat to answer',
    assessPrompt: 'Before planning this course, give me 3 graded multiple-choice placement questions (dsh-ui options cards, no answer key yet) to set the right level: ',
    cheatPrompt: 'Summarize this course into a one-page cheat sheet (core concepts, formulas, common traps) as a dsh-ui card (keyValue or table, under 4 KB): ',
    courseMindmapPrompt: 'Build a complete mind map for this course (root title = course name, stack branches by module with key concepts): ',
    chooseAfter: 'Want a recap?',
    makeMindmap: 'Make mind map',
    makeStory: 'Make memory story',
    read: 'Read up to here',
    continueRead: 'Continue reading',
    markRead: 'Mark studied',
    emptyCourse: 'No courses yet',
    emptyWrong: 'No mistakes yet',
    emptyReview: 'Nothing due today',
    aiClass: 'AI Class',
    course: 'Course',
    lesson: 'Lesson',
    wrong: 'Mistakes',
    note: 'Notes',
    progress: 'Progress',
    today: 'Today',
    due: 'Due',
    mastered: 'Mastered',
    askPrompt: 'What do you want to learn? Share your goal, level and weekly time.',
    explainPrompt: 'Explain this concept with intuition, precision and examples: ',
    practiceTopic: 'Give me practice problems for this lesson (questions only first, grade after I answer): ',
    quizPrompt: 'Write a short quiz without the answer key; I will answer first: ',
    reviewPrompt: 'Plan today’s practice from my mistakes and review schedule: ',
    cardExplain: 'AI Class · Step by step',
    cardReview: 'AI Class · Today’s review',
    cardWrong: 'AI Class · Mistake review',
    cardSummary: 'AI Class · Learner profile',
    profileCopied: 'Profile copied; paste it into chat for the tutor',
    profileSummary: 'Learner profile',
    profileHeader: 'Use my learner profile below to personalize the lesson:',
    goal: 'Goal',
    level: 'Level',
    key: 'Answer key',
    fix: 'Correct reasoning',
    days: 'days',
    del: 'Delete',
    cancel: 'Cancel',
    practice: 'Practice again',
    addLesson: 'Add lesson',
    unlinkBookLabel: 'Unlink textbook',
    targetPaperSelected: '追加到此试卷',
    selectTargetPaper: '设为追加目标',
    confirmAdd: 'Add',
    confirmCreate: 'Create',
    pasteTipShort: 'Paste text (under 4 KB; for long books use file import)',
    paperPasteLabel: 'Exam or grading text',
    paperManualHint: 'Pick a paper below (or leave unselected for a new one), paste text and save.',
    lessonCountLabel: 'Lessons: ',
    pasteTooLong: 'Text is too long for one form submit; import as a file instead',
    lessonNotFound: 'This lesson no longer exists',
    delBookConfirm: 'Delete linked textbook',
    delBookHint: 'Deleting a course keeps its textbook. Use the button below to free up textbook storage.',
    confirmDelBook: 'Delete this textbook? Stored chunks and linked exam papers will be removed; lessons stay unlinked.',
    paperSelectCourse: 'Pick a course for exam',
    paperSelectBook: 'Pick a textbook for exam',
    linkBook: 'Link textbook',
    selectBookPh: 'Choose a textbook',
    saveFailed: 'Save failed: storage full',
    backToList: 'Back to list',
  },
}

// 语言判定、截断与 ID 生成。cut 同时承担长度上限保护，避免视图或存储溢出。
const zh = (event) => !String(event?.locale ?? '').startsWith('en')
const T = (event) => W[zh(event) ? 'zh' : 'en']
const cut = (s, n) => safeStr(s, n)
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`

/**
 * 拼在出题提示词末尾的互动题卡规则：
 * - 开启「弹出互动题卡」时：要求模型用 dsh-go 原生 quiz 卡（手机当场判对错，不用打字）+ 回复末尾 options 互动卡（自动回传选择）。
 * - 关闭时：要求纯文字出题，不在同一回复里给答案，等用户文字作答后批改。
 */
function quizRuleText(isOn, isPaper = false) {
  if (!isOn) {
    return `【文字出题模式】请用清晰文字列出题目（选择题标 A/B/C/D），本轮只给题目、不给答案和解析，等我回复作答后再逐题批改。`
  }
  if (isPaper) {
    return `【试卷卡片格式要求（务必严格遵守）】
1. 不要输出一整篇纯文字试卷，也不要在开头把答案或解析暴露给我。
2. 把试卷按难度/模块分成若干部分（如 3 部分，每部分对应一轮回复），本轮先出第 1 部分（3–5 道题）：
   - 能用选项作答的题（选择、判断、能列出 3–4 个候选词/音标/式子的填空题）全部放进一个 \`\`\`dsh-ui 围栏的 v:2 quiz 卡片里（children 里放 1–5 个 {"type":"quiz","question":"题干","options":["选项A","选项B","选项C","选项D"],"answer":正确选项序号0起的数字或选项原文,"explain":"简短解析"}）。
   - 少量必须手写作答的简答题用正文简要列出（不超过 2 道），不要把 quiz 卡片内容重复写成文字。
3. 同一回复的最后再放一张 \`\`\`dsh-ui options 互动卡（最多 4 个选项，配 freetext: true 方便我提问）：
   options 包含「做完了，出下一部分」「我不会，给我点提示」「只讲解这部分错题（如果有）」「直接交卷看总评」。
4. 卡片写完立刻结束回复，不要再在卡片后面追加文字。`
  }
  return `【互动题卡格式要求（务必严格遵守）】
1. 禁止把选择题写成 "A. xx B. xx" 这样的纯文字列表，也不要在正文里写「答案：B」或提前剧透答案。
2. 用 1 张 \`\`\`dsh-ui 围栏的卡片出选择题/判断题/可列候选选项的填空题：根写 {"v":2,"type":"stack","title":"课堂小测","children":[{"type":"quiz","question":"清晰完整的题干","options":["选项1","选项2","选项3","选项4"],"answer":正确答案序号（从0数起）,"explain":"一句话点透为什么选它、易错点在哪"}]}（children 里放 2–4 个 quiz，不要超过 5 个，options 2–8 项，answer 必须在 options 范围内）。
3. 如果某道题需要我自由输入（如造句、写单词拼写、简述理由），用 \`\`\`dsh-ui options 卡给出 3–4 个参考选项并加 "freetext":"自己输入答案…"（放在 quiz 卡片之后）。
4. 在回复的最后放一张 \`\`\`dsh-ui options 互动卡（id 用 next，options 不超过 4 项，可带 freetext: true），例如：「再来一组题」「这道题我不会，给点提示」「讲讲错题」「继续往下讲新内容」。
5. 卡片写完后立即结束本轮回复（不要在 options 卡后面再写段落），等我点选卡片后自动发来的 [dsh-ui reply] 再继续互动。`
}

const paperTextFormatSuffix = '\n（注：当前用户关闭了互动题卡。请用清晰文字排版试卷和题号，本轮只出题目不给答案；若题目很多请先出选择题部分，等我作答后再继续。）'
// 主状态零值。新增字段时务必同时更新 blank()、normalize()（兼容旧数据）与导出逻辑。
const blank = () => ({
  courses: [],
  lessons: [],
  wrongs: [],
  cards: [],
  schedule: [],
  books: [],
  papers: [],
  courseClass: {},
  blocks: {},
  outcome: { mindmap: 'off', story: 'off' },
  profile: { goals: [], strengths: [], weak: [], preferences: '', updatedAt: 0 },
  settings: { dailyMinutes: 20, reviewDays: [1, 2, 4, 7, 15], autoTrack: true, stripNotice: true, interactiveQuiz: true, classMode: true, capMindmap: true, capQuiz: true, capProfile: false, capStory: false },
})

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const safeStr = (v, max = 200) => {
  if (v === null || v === undefined || typeof v === 'symbol' || typeof v === 'function') return ''
  if (typeof v === 'object') return ''
  try { return String(v).trim().slice(0, max) } catch { return '' }
}
const safeId = (v) => {
  const s = safeStr(v, 64).replace(/[^A-Za-z0-9_-]/g, '')
  return s || ''
}
const safeNum = (v, fallback = 0) => (Number.isFinite(Number(v)) ? Number(v) : fallback)
const safeInt = (v, fallback = 0, min = -1000000, max = 1000000) => {
  const n = Number(v)
  return Number.isInteger(n) ? Math.min(max, Math.max(min, n)) : fallback
}
// 清洗为可 JSON 序列化的普通对象（防止存储里残留的循环引用 / 原型键污染面板渲染）
const jsonSafe = (v, depth = 0) => {
  if (depth > 6) return null
  if (v === null || typeof v === 'string' || typeof v === 'boolean') return v
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0
  if (Array.isArray(v)) return v.slice(0, 60).map((x) => jsonSafe(x, depth + 1))
  if (isObj(v)) {
    const out = {}
    for (const [k, val] of Object.entries(v).slice(0, 60)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') continue
      const sv = jsonSafe(val, depth + 1)
      if (sv !== undefined) out[k] = sv
    }
    return out
  }
  return null
}

// 读取旧数据时：所有字段都做类型与长度保护（旧版漏拷了 wrongs/cards/papers/blocks 等字段，重启后会被清空）。
function normalize(raw) {
  const s = blank()
  if (!isObj(raw)) return s

  s.courses = (Array.isArray(raw.courses) ? raw.courses : [])
    .filter(isObj).slice(0, 40)
    .map((c) => ({
      id: safeId(c.id) || uid(),
      title: safeStr(c.title, COURSE_TITLE_MAX) || '未命名课程',
      bookId: safeId(c.bookId),
      createdAt: safeNum(c.createdAt, Date.now()),
    }))

  s.lessons = (Array.isArray(raw.lessons) ? raw.lessons : [])
    .filter(isObj).slice(0, 200)
    .map((l) => ({
      ...jsonSafe(l),
      id: safeId(l.id) || uid(),
      courseId: safeId(l.courseId),
      title: safeStr(l.title, 80) || '未命名课时',
      done: l.done === true,
      createdAt: safeNum(l.createdAt, Date.now()),
      bookChapterIndex: safeInt(l.bookChapterIndex, -1, -1, 1000),
    }))

  s.wrongs = (Array.isArray(raw.wrongs) ? raw.wrongs : [])
    .filter(isObj).slice(0, 300)
    .map((w) => ({
      ...jsonSafe(w),
      id: safeId(w.id) || uid(),
      topic: safeStr(w.topic, 80),
      question: safeStr(w.question, 300),
      answer: safeStr(w.answer, 300),
      fix: safeStr(w.fix, 300),
      lastAt: safeNum(w.lastAt, Date.now()),
      nextAt: safeNum(w.nextAt, 0),
      interval: Math.max(1, safeInt(w.interval, 1, 1, 365)),
      streak: Math.max(0, safeInt(w.streak, 0, 0, 1000)),
      wrongCount: Math.max(1, safeInt(w.wrongCount, 1, 1, 10000)),
      status: safeStr(w.status, 20) || 'review',
    }))

  s.cards = (Array.isArray(raw.cards) ? raw.cards : [])
    .filter(isObj).slice(0, 200)
    .map((c) => ({
      id: safeId(c.id) || uid(),
      kind: safeStr(c.kind, 20) || 'note',
      topic: safeStr(c.topic, 80),
      title: safeStr(c.title, 80),
      front: safeStr(c.front, 600),
      back: safeStr(c.back, 300),
      ...(isObj(c.view) ? { view: jsonSafe(c.view) } : {}),
      interval: Math.max(1, safeInt(c.interval, 1, 1, 365)),
      streak: Math.max(0, safeInt(c.streak, 0, 0, 1000)),
      nextAt: safeNum(c.nextAt, 0),
      createdAt: safeNum(c.createdAt, Date.now()),
    }))

  s.schedule = (Array.isArray(raw.schedule) ? raw.schedule : [])
    .filter(isObj).slice(0, 200)
    .map((x) => ({
      id: safeId(x.id) || uid(),
      topic: safeStr(x.topic, 80),
      kind: safeStr(x.kind, 20) || 'study',
      at: safeNum(x.at, Date.now()),
      done: x.done === true,
    }))

  s.books = (Array.isArray(raw.books) ? raw.books : [])
    .filter(isObj).slice(0, MAX_BOOKS)
    .map((b) => {
      const chapters = (Array.isArray(b.chapters) ? b.chapters : [])
        .filter(isObj).slice(0, 300)
        .map((ch) => ({
          title: safeStr(ch.title, 60) || '章节',
          preview: safeStr(ch.preview, 200),
          chunks: Math.max(0, safeInt(ch.chunks, 0, 0, 300)),
        }))
      const count = Math.max(0, chapters.length, safeInt(b.chapterCount, chapters.length, 0, 300))
      const done = Math.min(count, Math.max(0, safeInt(b.done, 0, 0, count)))
      const chapterIndex = Math.min(Math.max(0, count - 1), Math.max(0, safeInt(b.chapterIndex, 0, 0, Math.max(0, count - 1))))
      return {
        id: safeId(b.id) || uid(),
        title: safeStr(b.title, 80) || '未命名教材',
        status: ['active', 'paused', 'done'].includes(b.status) ? b.status : 'paused',
        chapterIndex,
        chapterCount: count,
        chapter: safeStr(b.chapter, 80) || chapters[chapterIndex]?.title || safeStr(b.title, 80),
        done,
        chapters,
        bytes: Math.max(0, safeInt(b.bytes, 0, 0, 10_000_000)),
        createdAt: safeNum(b.createdAt, Date.now()),
        lastAt: safeNum(b.lastAt, Date.now()),
        nextAt: safeNum(b.nextAt, 0),
      }
    })

  s.papers = (Array.isArray(raw.papers) ? raw.papers : [])
    .filter(isObj).slice(0, 30)
    .map((p) => ({
      id: safeId(p.id) || uid(),
      bookId: safeId(p.bookId),
      courseId: safeId(p.courseId),
      bookTitle: safeStr(p.bookTitle, 80),
      scope: safeStr(p.scope, 80) || safeStr(p.bookTitle, 60) || '试卷',
      preview: safeStr(p.preview, 120),
      at: safeNum(p.at, Date.now()),
      status: p.status === 'graded' ? 'graded' : 'pending',
    }))

  if (isObj(raw.courseClass)) {
    for (const [k, v] of Object.entries(raw.courseClass).slice(0, 40)) {
      const sid = safeStr(v, 128)
      if (sid && !k.startsWith('__') && k !== 'constructor' && k !== 'prototype') s.courseClass[safeStr(k, 64)] = sid
    }
  }

  if (isObj(raw.blocks)) {
    for (const [key, b] of Object.entries(raw.blocks).slice(0, 55)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor' || !isObj(b)) continue
      s.blocks[safeStr(key, 80)] = {
        view: jsonSafe(b.view),
        title: safeStr(b.title, 80),
        updatedAt: safeNum(b.updatedAt, Date.now()),
      }
    }
  }

  if (isObj(raw.outcome)) {
    s.outcome.mindmap = raw.outcome.mindmap === 'on' ? 'on' : 'off'
    s.outcome.story = raw.outcome.story === 'on' ? 'on' : 'off'
  }
  if (isObj(raw.profile)) {
    for (const k of ['goals', 'strengths', 'weak']) {
      if (Array.isArray(raw.profile[k])) s.profile[k] = raw.profile[k].map((v) => safeStr(v, 120)).filter(Boolean).slice(0, 30)
    }
    s.profile.preferences = safeStr(raw.profile.preferences, 2000)
    s.profile.updatedAt = safeNum(raw.profile.updatedAt, 0)
  }
  if (isObj(raw.settings)) {
    s.settings.dailyMinutes = Math.min(240, Math.max(5, safeNum(raw.settings.dailyMinutes, 20)))
    if (Array.isArray(raw.settings.reviewDays) && raw.settings.reviewDays.length) {
      s.settings.reviewDays = raw.settings.reviewDays.map((n) => Math.min(60, Math.max(1, safeInt(n, 1)))).slice(0, 8)
    }
    s.settings.autoTrack = raw.settings.autoTrack !== false
    s.settings.stripNotice = raw.settings.stripNotice !== false
    s.settings.interactiveQuiz = raw.settings.interactiveQuiz !== false
    s.settings.classMode = raw.settings.classMode !== false
    // 首次升级旧数据时：默认沿用现有的「记忆导图」和「随堂测」胶囊
    const hasCapKeys = ['capMindmap', 'capQuiz', 'capProfile', 'capStory'].some((k) => typeof raw.settings[k] === 'boolean')
    s.settings.capMindmap = hasCapKeys ? raw.settings.capMindmap === true : true
    s.settings.capQuiz = hasCapKeys ? raw.settings.capQuiz === true : true
    s.settings.capProfile = hasCapKeys ? raw.settings.capProfile === true : false
    s.settings.capStory = hasCapKeys ? raw.settings.capStory === true : false
    // 强制最多 2 个，防止损坏数据
    const order = ['capMindmap', 'capQuiz', 'capProfile', 'capStory']
    if (order.filter((k) => s.settings[k]).length > 2) {
      let left = 2
      for (const k of order) {
        if (s.settings[k]) { s.settings[k] = left > 0; left-- }
      }
    }
  }
  return s
}

// 从模型回复的 dsh-ui 围栏与纯文本中提取标题、小测题面、答案要点。
// 模型偶尔输出不严谨的 JSON，解析失败时静默跳过，不阻断主流程。
function parseReply(text) {
  const out = { cards: [], title: '', question: '', answer: '', explain: '' }
  const src = String(text ?? '')
  const fences = [...src.matchAll(/```dsh-ui\s*\n([\s\S]*?)```/gi)]
  for (const m of fences) {
    try {
      const view = JSON.parse(m[1].trim())
      if (!view || typeof view !== 'object') continue
      out.cards.push(view)
      if (!out.title && typeof view.title === 'string') out.title = cut(view.title, 60)
      const scan = (node) => {
        if (!node || typeof node !== 'object') return
        if (Array.isArray(node)) { for (const x of node) scan(x); return }
        // 原生 quiz 题卡：题干在 question，答案序号在 answer，解析在 explain（判分在手机上完成，卡片不会外发）
        if (node.type === 'quiz' && !out.question) {
          const q = node.question || node.text || node.title
          if (typeof q === 'string') out.question = cut(q, 300)
          const opts = Array.isArray(node.options) ? node.options : []
          const ans = node.answer
          const pick = (i) => (typeof opts[i] === 'string' ? opts[i] : String(i))
          if (Array.isArray(ans)) out.answer = ans.map((v) => typeof v === 'number' ? pick(v) : String(v)).join('；').slice(0, 300)
          else if (typeof ans === 'number') out.answer = cut(pick(ans), 300)
          else if (typeof ans === 'string') out.answer = cut(ans, 300)
          if (typeof node.explain === 'string') out.explain = cut(node.explain, 300)
        }
        if (node.type === 'options' && !out.question) {
          const opts = Array.isArray(node.options) ? node.options : []
          const labels = opts.map((o) => (typeof o === 'string' ? o : o?.label)).filter(Boolean)
          // options 卡本身是让学生选的控件，题干通常在正文；这里只记录选项作为参考，不冒充题干
          if (!out.optionHint && labels.length) out.optionHint = labels.join(' / ').slice(0, 120)
        }
        if ((node.type === 'callout' || node.type === 'text') && !out.explain && typeof node.text === 'string') {
          if (/解析|答案|考点|explain/i.test(node.text)) out.explain = cut(node.text, 300)
        }
        if (Array.isArray(node.children)) scan(node.children)
        if (Array.isArray(node.items)) scan(node.items)
      }
      scan(view)
    } catch { /* 模型偶尔输出不严谨的 JSON，跳过即可 */ }
  }
  if (!out.question) {
    const q = src.match(/(?:^|\n)\s*(?:\d+[.、)]|Q\d+[:.])\s*([^\n]{6,200})/i)
    if (q) out.question = cut(q[1], 300)
    else if (out.optionHint && src.trim()) out.question = cut(src.replace(/```[\s\S]*?```/g, '').trim(), 300)
  }
  if (!out.answer) {
    const a = src.match(/(?:答案|参考答案|正确选项)\s*[:：]\s*([^\n]{1,120})/)
    if (a) out.answer = cut(a[1], 300)
  }
  return out
}

// 汇总所有到期复习项：教材进度、错题本、闪卡，按到期时间升序排列。
function dueItems(state, now) {
  const list = []
  for (const b of state.books) {
    if (b.status !== 'active') continue
    const next = Number(b.nextAt) || 0
    if (next <= now) list.push({ kind: 'book', id: b.id, title: cut(b.title, 40), subtitle: cut(b.chapter, 30), due: next })
  }
  for (const w of state.wrongs) {
    const next = Number(w.nextAt) || 0
    if (next <= now) list.push({ kind: 'wrong', id: w.id, title: cut(w.question, 40), subtitle: cut(w.topic, 30), due: next })
  }
  for (const c of state.cards) {
    if (c.kind !== 'flashcard') continue
    const next = Number(c.nextAt) || 0
    if (next <= now) list.push({ kind: 'flashcard', id: c.id, title: cut(c.front, 40), subtitle: cut(c.topic, 30), due: next })
  }
  return list.sort((a, b) => a.due - b.due)
}

/** 插件入口。只在带 dsh-go 桥接的宿主上运行；不声明可选注入 ['dshGo?']。 */
export function apply(ctx) {
  let disposed = false
  const cleanups = []
  const onDispose = (fn) => { cleanups.push(fn) }
  const cleanupAll = () => {
    if (disposed) return
    disposed = true
    for (const fn of cleanups.splice(0).reverse()) { try { fn() } catch {} }
  }
  // 兼容 Cordis 的 ctx.effect / ctx.on('dispose') 以及极简测试 mock（无这两个方法时跳过）
  try {
    if (typeof ctx.effect === 'function') ctx.effect(() => cleanupAll, 'ai-class-cleanup')
  } catch { /* 忽略 */ }
  try {
    if (typeof ctx.on === 'function') ctx.on('dispose', cleanupAll)
  } catch { /* 忽略 */ }

  ctx.inject(['dshGo'], (ctx) => {
    if (disposed) return
    const api = ctx.dshGo
    const storage = api.storage
    const memory = blank()
    let cached = null
    // 把一次 state 写盘与所有并发 mutate 串行化，避免「两次后台导入同时读-改-写」互相覆盖丢书。
    let writeChain = Promise.resolve()

    let saveFailed = false
    const readFresh = async () => {
      try {
        const raw = await storage.get(GLOBAL_KEY)
        const st = normalize(raw)
        cached = st
        return st
      } catch { return cached ? structuredClone(cached) : normalize(memory) }
    }

    const load = async () => {
      if (cached) return cached
      return readFresh()
    }

    // 只写状态本身；返回是否真正写盘成功（空间满/配额错误时返回 false 而不是谎报已保存）。
    const persist = async (state) => {
      try {
        const json = JSON.stringify(state)
        if (Buffer.byteLength(json, 'utf8') > 60_000) throw new Error('state-too-large')
        await storage.set(GLOBAL_KEY, state)
        saveFailed = false
        return true
      } catch {
        saveFailed = true
        return false
      }
    }

    // mutate 串行执行，fn(state) 内只做同步状态修改（严禁在 fn 内再调用 mutate 或写其他键），返回 { ok, result }。
    const mutate = (fn) => {
      const task = writeChain.then(async () => {
        const base = await readFresh()
        const result = fn(base)
        const ok = await persist(base)
        cached = base
        if (!ok) Object.assign(memory, base)
        return { ok, result }
      })
      writeChain = task.then(() => undefined, () => undefined)
      return task
    }

    // 状态条错误提示：保存失败时反馈给用户，而不是假装已保存
    const failSaveToast = (event) => ({ toast: T(event).saveFailed })
    // 面板在线数据推送注册表：后台写入完成后主动推新数据给已打开的面板（refresh 只刷视图不重跑 data）
    const panelTickers = new Map()
    const registerPanelTick = (panelId, tick) => {
      if (!panelTickers.has(panelId)) panelTickers.set(panelId, new Set())
      panelTickers.get(panelId).add(tick)
      tick().catch?.(() => {})
      return () => panelTickers.get(panelId)?.delete(tick)
    }
    const notifyPanel = (panelId) => {
      for (const fn of [...(panelTickers.get(panelId) || [])]) {
        try { Promise.resolve(fn()).catch(() => {}) } catch { /* 单个订阅者异常忽略 */ }
      }
      for (const pushStrip of [...stripPushers]) {
        try { Promise.resolve(pushStrip()).catch(() => {}) } catch {}
      }
    }
    // 面板 emit 保护：桥接限制单次 data <= 32 KiB（超限会触发 violation），超限时裁剪最大数组字段后重发。
    const emitSafe = (emit, data) => {
      try {
        const str = JSON.stringify(data)
        if (Buffer.byteLength(str, 'utf8') <= 30_000) { emit(data); return }
      } catch { return }
      const copy = { ...data }
      for (const [k, v] of Object.entries(copy)) {
        if (Array.isArray(v) && v.length > 10) copy[k] = v.slice(0, 10)
      }
      emit(copy)
    }

    const loadNotes = async (scope) => {
      const sid = scope?.sessionId
      if (!sid) return []
      try {
        const raw = await storage.session(sid).get(SESSION_KEY)
        return Array.isArray(raw) ? raw.slice(-100) : []
      } catch { return [] }
    }
    const saveNotes = async (scope, notes) => {
      const sid = scope?.sessionId
      if (!sid) return
      try { await storage.session(sid).set(SESSION_KEY, notes.slice(-100)) } catch { /* 忽略配额错误 */ }
    }
    const pushNote = async (scope, entry) => {
      const notes = await loadNotes(scope)
      notes.push({ ...entry, at: Date.now() })
      await saveNotes(scope, notes)
    }
    // 教材相关助手：bookKey/readChapter/writeChapters/dropBook 实现分片读写与清理。
    const activeBook = async () => {
      const st = await load()
      return st.books.find((b) => b.status === 'active') || st.books[0] || null
    }
    const bookBrief = (b) => b
      ? `${b.title}（已学 ${b.done}/${b.chapterCount} 节，当前：${b.chapter}）`
      : ''
    const bookKey = (id, i, k) => `book/${id}/${i}/${k}`

    const readChapter = async (b, i) => {
      if (!b || !Array.isArray(b.chapters) || i < 0 || i >= b.chapters.length) return ''
      const c = b.chapters[i]
      if (!c || typeof c !== 'object') return ''
      if (typeof c.text === 'string') return c.text
      const n = Math.max(0, Number(c.chunks) || 0)
      if (!n) return typeof c.preview === 'string' ? c.preview : ''
      const parts = []
      for (let k = 0; k < n; k++) {
        try {
          const v = await storage.get(bookKey(b.id, i, k))
          if (typeof v === 'string') parts.push(v)
          else break
        } catch { break }
      }
      if (parts.length === n) return parts.join('')
      return parts.length ? parts.join('') : (typeof c.preview === 'string' ? c.preview : '')
    }

    // 按 UTF-8 字节上限切分字符串（绝不把多字节汉字拦腰截断成乱码）
    const sliceUtf8 = (str, maxBytes) => {
      const buf = Buffer.from(String(str ?? ''), 'utf8')
      if (buf.byteLength <= maxBytes) return { text: String(str ?? ''), rest: '' }
      let end = Math.min(maxBytes, buf.byteLength)
      while (end > 0 && (buf[end] & 0xc0) === 0x80) end--
      return { text: buf.subarray(0, end).toString('utf8'), rest: buf.subarray(end).toString('utf8') }
    }

    // 精确列出某本教材在存储里实际存在的分片键（旧版循环 300*200=6 万次空调用 storage.delete，每次都会读盘解析整个 global.json！）
    const dropRawChunks = async (id) => {
      if (!id) return
      const prefix = `book/${id}/`
      try {
        const keys = await storage.list(prefix)
        for (const key of keys) {
          try { await storage.delete(key) } catch { /* 忽略单个键删除失败 */ }
        }
      } catch { /* list 失败时按已知 books 元数据兜底由调用方处理 */ }
    }

    // 试卷正文存独立键 paper/<id>（上限 32KB UTF-8、最多 12 份共 384KB，连同教材 480KB 与主状态总占用稳低于 1 MiB 插件总配额），主状态只放摘要
    const MAX_PAPER_BODY_KEYS = 12
    const savePaperBody = async (pid, body, paperMetaList = []) => {
      if (!pid) return false
      const part = sliceUtf8(String(body || ''), 32_000).text
      if (!part) return false
      try {
        const existing = await storage.list('paper/')
        // 按索引里的时间戳从最老开始淘汰（而不是按随机 id 字典序乱删），并跳过本次要写入的 pid
        const rank = new Map((paperMetaList || []).map((p) => [p.id, Number(p.at) || 0]))
        let remaining = [...existing]
        while (remaining.length >= MAX_PAPER_BODY_KEYS && !remaining.includes(`paper/${pid}`)) {
          remaining.sort((a, b) => (rank.get(a.slice(6)) || 0) - (rank.get(b.slice(6)) || 0))
          const victim = remaining.shift()
          await storage.delete(victim).catch(() => {})
        }
        await storage.set(`paper/${pid}`, part)
        return true
      } catch { return false }
    }

    const readPaperBody = async (pItem) => {
      if (!pItem) return ''
      if (typeof pItem.textFull === 'string' && pItem.textFull) return pItem.textFull
      try {
        const full = await storage.get(`paper/${pItem.id}`)
        if (typeof full === 'string' && full) return full
      } catch { /* fallback 到 preview */ }
      return pItem.preview || ''
    }

    // 按教材章节为课程补齐课时（已有章节不重复添加），返回新增数量。只能在 mutate 内同步调用。
    const syncBookLessons = (s, book, courseId) => {
      const c = s.courses.find((x) => x.id === courseId)
      if (!c || !book || !Array.isArray(book.chapters)) return 0
      if (!c.bookId) c.bookId = book.id
      if (c.bookId !== book.id) return 0
      const covered = new Set(s.lessons.filter((l) => l.courseId === courseId && l.bookChapterIndex >= 0).map((l) => l.bookChapterIndex))
      let added = 0
      book.chapters.forEach((ch, i) => {
        if (covered.has(i) || s.lessons.length >= 200) return
        s.lessons.push({ id: uid(), courseId, title: cut(ch.title, 80), done: i < (book.done || 0), createdAt: Date.now(), bookChapterIndex: i })
        added++
      })
      return added
    }

    // 预估教材在预算内的实际分片数（不超过单本 MAX_BOOK_BYTES 与全局剩余预算）
    const estimateBookChunks = (rawChapters, budgetBytes) => {
      let used = 0
      let count = 0
      for (const ch of rawChapters) {
        if (used >= budgetBytes) break
        const bytes = Math.min(Buffer.byteLength(String(ch.text || ''), 'utf8'), budgetBytes - used)
        used += bytes
        count += Math.max(1, Math.ceil(bytes / CHUNK_BYTES))
      }
      return count
    }

    // 写一本教材的所有章节分片；只能在写队列任务内调用（保证预算检查原子性），失败时精确清理已写分片。
    const writeChapters = async (id, rawChapters, remainingBudget) => {
      const meta = []
      let budgetLeft = Math.max(0, remainingBudget)
      let bytesUsed = 0
      let truncated = false
      const writtenKeys = []
      try {
        for (let i = 0; i < rawChapters.length; i++) {
          if (budgetLeft <= 4096) { truncated = true; break }
          const rawText = String(rawChapters[i].text || '')
          if (!rawText.trim()) continue
          const { text: body, rest } = sliceUtf8(rawText, Math.min(budgetLeft, MAX_BOOK_BYTES))
          if (rest) truncated = true
          const byteLen = Buffer.byteLength(body, 'utf8')
          budgetLeft -= byteLen
          const partCount = Math.max(1, Math.ceil(byteLen / CHUNK_BYTES))
          let cursor = 0
          for (let k = 0; k < partCount; k++) {
            const key = bookKey(id, i, k)
            writtenKeys.push(key)
            const part = sliceUtf8(body.slice(cursor), CHUNK_BYTES).text
            cursor += part.length
            await storage.set(key, part)
          }
          meta.push({ title: cut(rawChapters[i].title, 60) || `第 ${meta.length + 1} 节`, preview: cut(body.replace(/\s+/g, ' '), 200), chunks: partCount })
          bytesUsed += byteLen
        }
      } catch (err) {
        for (const k of writtenKeys) { try { await storage.delete(k) } catch {} }
        throw err
      }
      meta.totalBytes = bytesUsed
      meta.truncated = truncated || meta.length < rawChapters.length
      return meta
    }

    // 删除教材：清理正文分片、关联试卷正文，保留课程与课时但解除教材关联（可关联其他教材），不静默删课。
    const dropBook = async (bookId) => {
      if (!bookId) return { ok: false }
      await dropRawChunks(bookId)
      const droppedPaperIds = []
      const { ok } = await mutate((s) => {
        s.books = s.books.filter((x) => x.id !== bookId)
        s.papers = s.papers.filter((p) => {
          if (p.bookId === bookId) { droppedPaperIds.push(p.id); return false }
          return true
        })
        for (const c of s.courses) {
          if (c.bookId === bookId) c.bookId = ''
        }
        for (const l of s.lessons) {
          if (l.bookChapterIndex >= 0 && !s.courses.find((c) => c.id === l.courseId)?.bookId) {
            l.bookChapterIndex = -1
          }
        }
      })
      for (const pid of droppedPaperIds) {
        try { await storage.delete(`paper/${pid}`) } catch {}
      }
      notifyPanel('class-lessons')
      notifyPanel('class-books')
      notifyPanel('class-review')
      notifyPanel('class-home')
      return { ok }
    }

    // 在串行写队列内原子完成「检查预算 → 写分片 → 写主状态与排课」，并发导入两本书不会互相覆盖或超配额。
    const addBook = async (title, text, event) => {
      const t = T(event)
      const cleanText = String(text || '').replace(/\r\n?/g, '\n').trim()
      if (!cleanText) return { toast: t.bookEmpty }
      const raw = splitChapters(cleanText, { maxChapters: MAX_CHAPTERS })
      const name = cut(title, 80) || cut(raw[0]?.title, 80) || t.bookTitle
      const courseTitle = cut(title, COURSE_TITLE_MAX) || cut(raw[0]?.title, COURSE_TITLE_MAX) || t.bookTitle

      const task = writeChain.then(async () => {
        const st = await readFresh()
        if (st.books.length >= MAX_BOOKS) return { ok: false, toast: t.tooManyBooks }
        const usedBookBytes = st.books.reduce((acc, b) => acc + (b.bytes || 0), 0)
        let bookKeysNow = []
        try { bookKeysNow = await storage.list('book/') } catch {}
        const remainingBudget = Math.min(MAX_BOOK_BYTES, Math.max(0, ALL_BOOKS_BYTES - usedBookBytes - 16_000))
        const estChunks = estimateBookChunks(raw, remainingBudget)
        const remainingKeyBudget = Math.min(BOOK_CHUNK_BUDGET, 230) - bookKeysNow.length
        if (remainingBudget <= 16_000 || estChunks > remainingKeyBudget - 4) {
          return { ok: false, toast: t.bookSpaceFull }
        }
        const id = uid()
        let chapters
        try {
          chapters = await writeChapters(id, raw, remainingBudget)
        } catch {
          await dropRawChunks(id)
          return { ok: false, toast: t.bookSpaceFull }
        }
        if (!chapters.length) {
          await dropRawChunks(id)
          return { ok: false, toast: t.bookEmpty }
        }
        for (const b of st.books) if (b.status === 'active') b.status = 'paused'
        st.books.unshift({
          id, title: name, status: 'active',
          chapterIndex: 0, chapterCount: chapters.length,
          chapter: chapters[0]?.title || name,
          done: 0, chapters, bytes: chapters.totalBytes || 0,
          createdAt: Date.now(), lastAt: Date.now(), nextAt: Date.now(),
        })
        const course = { id: uid(), title: courseTitle, bookId: id, createdAt: Date.now() }
        st.courses.unshift(course)
        st.courses = st.courses.slice(0, 40)
        syncBookLessons(st, st.books[0], course.id)
        st.profile.goals.unshift(courseTitle)
        st.profile.goals = st.profile.goals.slice(0, 30)
        const ok = await persist(st)
        if (!ok) {
          await dropRawChunks(id)
          st.books = st.books.filter((b) => b.id !== id)
          st.courses = st.courses.filter((c) => c.id !== course.id)
          st.lessons = st.lessons.filter((l) => l.courseId !== course.id)
          cached = st
          return { ok: false, toast: t.bookSpaceFull }
        }
        return { ok: true, courseId: course.id, truncated: chapters.truncated }
      })
      writeChain = task.then(() => undefined, () => undefined)
      const r = await task.catch(() => ({ ok: false, toast: t.bookReadFail }))
      if (!r.ok) return { toast: r.toast || t.bookReadFail }
      notifyPanel('class-lessons')
      notifyPanel('class-home')
      notifyPanel('class-review')
      const truncTip = r.truncated ? t.truncatedTip : ''
      return { toast: `${t.bookImported}：${courseTitle}${truncTip}`.slice(0, 40), open: 'panel:class-lessons' }
    }

    // 为指定课程拼一段用于精讲/出题的上下文（含教材章节原文片段，控制在安全长度内）
    const buildCourseContext = async (st, course) => {
      const lessons = st.lessons.filter((l) => l.courseId === course.id)
      const titles = lessons.map((l) => l.title).join('、')
      let excerpt = ''
      let bookInfo = ''
      const book = st.books.find((b) => b.id === course.bookId)
      if (book && Array.isArray(book.chapters) && book.chapters.length) {
        bookInfo = `\n关联教材：${book.title}（已读 ${book.done}/${book.chapterCount} 节，当前：${book.chapter}）`
        const first = lessons.find((l) => l.bookChapterIndex >= 0 && l.bookChapterIndex < book.chapters.length && !l.done)
        const idx = Math.max(0, Math.min(first ? first.bookChapterIndex : (book.chapterIndex || 0), book.chapters.length - 1))
        const body = await readChapter(book, idx)
        if (body) excerpt = `\n教材「${book.chapters[idx]?.title || ''}」原文片段：\n${cut(body, 1400)}`
      }
      return { titles: cut(titles, 500), bookInfo, excerpt, lessonCount: lessons.length }
    }
    // 推进一章进度；同步把已完成章节的关联课时标记已学；读完最后一章时取消复习提醒。
    const advanceBook = async (id, event) => {
      const t = T(event)
      let finished = false
      let bookTitle = ''
      let next = 0
      let count = 0
      const { ok } = await mutate((s) => {
        const item = s.books.find((x) => x.id === id)
        if (!item || !item.chapterCount) return
        bookTitle = item.title
        count = item.chapterCount
        next = Math.min(item.chapterCount, (Number(item.done) || 0) + 1)
        item.done = next
        const nextIdx = Math.min(item.chapterCount - 1, next)
        item.chapterIndex = nextIdx
        item.chapter = item.chapters[nextIdx]?.title || item.title
        item.lastAt = Date.now()
        finished = next >= item.chapterCount
        item.nextAt = finished ? 0 : Date.now() + DAY
        if (finished) item.status = 'done'
        else if (item.status === 'done') item.status = 'active'
        // 同步推进关联课程的课时状态（bookChapterIndex 小于 next 即视为已学）
        const courseIds = new Set(s.courses.filter((c) => c.bookId === id).map((c) => c.id))
        for (const l of s.lessons) {
          if (courseIds.has(l.courseId) && l.bookChapterIndex >= 0 && l.bookChapterIndex < next) l.done = true
        }
        s.profile.updatedAt = Date.now()
      })
      if (!bookTitle) return { toast: t.noBook }
      notifyPanel('class-lessons')
      notifyPanel('class-review')
      notifyPanel('class-home')
      if (!ok) return failSaveToast(event)
      return {
        toast: (finished ? `${t.markRead} · ${bookTitle}` : `${t.read} ${next}/${count}`).slice(0, 40),
        refresh: true,
      }
    }

    // 一键出卷：取当前章节及前两章作为范围，附 1200 字教材片段拼成提示词填入输入框。
    // 不自动发送；模型生成后由 turn.completed 自动存档试卷与批改结果。
    let capsOpenParamsSupported = false
    onDispose(() => { capsOpenParamsSupported = false })
    const rememberCaps = (caps) => {
      if (Array.isArray(caps?.features) && caps.features.includes('open-params')) capsOpenParamsSupported = true
    }

    const buildClassBriefing = async (st, course) => {
      const ctxInfo = await buildCourseContext(st, course)
      const weak = st.wrongs.slice(0, 5).map((w) => cut(w.question, 40)).filter(Boolean)
      return [
        `【课程档案】课程：${course.title}（共 ${ctxInfo.lessonCount} 讲）`,
        ctxInfo.titles ? `课程大纲：${ctxInfo.titles}` : '',
        ctxInfo.bookInfo || '',
        weak.length ? `最近薄弱点参考：${weak.join('；')}` : '',
      ].filter(Boolean).join('\n')
    }

    const courseClassAvailable = () => Boolean(typeof ctx.get === 'function' && ctx.get('sessionController')?.create && ctx.get('sessionController')?.prompt)

    /**
     * 上课模式统一入口：把一段课堂指令发送到「本课程专属课堂会话」并跳转过去自动开讲。
     * 已绑定课堂则复用保持上下文连续；未绑定/强制重开/旧会话失效则创建绑定 ai-class 预设的新会话。
     * 失败时返回 fallbackInsert 由调用方退回普通 insert 模式。
     */
    const launchOrSendToClass = async (courseId, promptBody, event, opts = {}) => {
      const st = await load()
      const t = T(event)
      const course = st.courses.find((c) => c.id === courseId)
      if (!course) return { fallbackInsert: promptBody, toast: t.noCourse }
      const controller = typeof ctx.get === 'function' ? ctx.get('sessionController') : undefined
      if (!controller || typeof controller.create !== 'function' || typeof controller.prompt !== 'function') {
        return { fallbackInsert: promptBody }
      }
      const usePreset = opts.presetId || 'ai-class'
      let sessionId = ''
      let createdNew = false
      if (!opts.forceNew) sessionId = st.courseClass?.[course.id] || ''

      const createFresh = async () => {
        const created = await controller.create({ agentPreset: usePreset })
        sessionId = String(created?.sessionId || '')
        if (!sessionId) throw new Error('no sessionId returned')
        createdNew = true
        try { await controller.rename?.({ sessionId, title: `课堂 · ${cut(course.title, 20)}` }) } catch {}
        await mutate((s) => {
          s.courseClass = s.courseClass || {}
          s.courseClass[course.id] = sessionId
        })
      }

      const sendPrompt = async () => {
        const briefing = createdNew || opts.includeBriefing ? `\n\n${await buildClassBriefing(st, course)}` : ''
        const contentText = `${promptBody}${briefing}`.slice(0, 6000)
        const requestId = `ai-class-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
        const sig = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(15000) : new AbortController().signal
        await controller.prompt(
          { sessionId, requestId, content: [{ type: 'text', text: contentText }], mode: 'queue' },
          sig,
        )
      }

      try {
        if (!sessionId) await createFresh()
        try {
          await sendPrompt()
        } catch (firstErr) {
          if (createdNew) throw firstErr
          sessionId = ''
          await createFresh()
          await sendPrompt()
        }
      } catch {
        return { fallbackInsert: promptBody, toast: t.openClassFailed }
      }

      notifyPanel('class-lessons')
      void capsOpenParamsSupported
      return {
        openResult: { type: 'open', page: 'session', params: { sessionId } },
        createdNew,
      }
    }

    const finishClassAction = (r, event) => {
      if (r.openResult) {
        return [
          r.openResult,
          { toast: (r.createdNew ? '已进入专属课堂，老师开讲中…' : '已发到专属课堂，老师正在回复…') },
        ]
      }
      return [
        { insert: String(r.fallbackInsert || '').slice(0, 2000), ...(r.toast ? { toast: r.toast } : {}) },
      ]
    }

    const runCourseClassAction = async (scope, event, buildBodyFn) => {
      const st = await load()
      const t = T(event)
      const cid = resolveCourseId(scope, event)
      const course = st.courses.find((c) => c.id === cid)
      if (!course) return { toast: t.noCourse }
      const body = await buildBodyFn(st, course, t)
      if (st.settings.classMode !== false && courseClassAvailable()) {
        const r = await launchOrSendToClass(course.id, body, event)
        return finishClassAction(r, event)
      }
      return { insert: body }
    }

    // 面板三级导航状态：按 scope（sessionId）隔离，避免多会话/多端并发打开课程面板时互相串台。
    // 无 sessionId 的 placement（如 features）归入 __global__；最多缓存 32 个 scope 防内存无限增长。
    const courseNavMap = new Map()
    const navKeyOf = (scope) => (typeof scope?.sessionId === 'string' && scope.sessionId ? scope.sessionId : '__global__')
    const navOf = (scope) => {
      const key = navKeyOf(scope)
      let nav = courseNavMap.get(key)
      if (!nav) {
        if (courseNavMap.size >= 32) {
          const oldest = courseNavMap.keys().next().value
          courseNavMap.delete(oldest)
        }
        nav = { mode: 'list', courseId: null, lessonId: null }
        courseNavMap.set(key, nav)
      } else {
        // 触热度移到末尾（Map 保持插入顺序）
        courseNavMap.delete(key)
        courseNavMap.set(key, nav)
      }
      return nav
    }
    // 解析一次面板点击真正指向的课程/课时：优先取按钮 args 里的 id（防并发串台），否则取该 scope 的 nav。
    const resolveCourseId = (scope, event) => {
      const id = event?.value?.id
      return typeof id === 'string' && id ? id : (navOf(scope).courseId || '')
    }
    const resolveLessonId = (scope, event) => {
      const id = event?.value?.id
      return typeof id === 'string' && id ? id : (navOf(scope).lessonId || '')
    }

    const makePaper = async (id, event, courseId) => {
      const st = await load()
      const t = T(event)
      if (courseId) {
        const course = st.courses.find((c) => c.id === courseId)
        if (!course) return { toast: t.noCourse }
        const ctxInfo = await buildCourseContext(st, course)
        const prompt = `${t.paperPrompt}\n课程：${course.title}｜课时范围：${ctxInfo.titles || course.title}（共 ${ctxInfo.lessonCount} 讲）${ctxInfo.excerpt ? `\n${ctxInfo.excerpt}` : ''}\n\n${quizRuleText(st.settings.interactiveQuiz !== false, true)}`
        const { ok } = await mutate((s) => {
          s.papers.unshift({ id: uid(), bookId: course.bookId || '', courseId: course.id, bookTitle: course.title, scope: cut(`${course.title}（${ctxInfo.lessonCount}讲）`, 60), at: Date.now(), status: 'pending' })
          s.papers = s.papers.slice(0, 30)
        })
        notifyPanel('class-books')
        if (!ok) return failSaveToast(event)
        return { insert: prompt.slice(0, 2000), toast: t.paperTitle }
      }
      const b = id ? st.books.find((x) => x.id === id) : (st.books.find((x) => x.status === 'active') || st.books[0])
      if (!b || !Array.isArray(b.chapters) || !b.chapters.length) return { toast: b && !b.chapters?.length ? t.noBook : t.noBook }
      const curIdx = Math.max(0, Math.min(b.chapterCount - 1, b.chapterIndex || 0))
      const from = Math.max(0, curIdx - 2)
      const to = Math.min(b.chapterCount - 1, curIdx)
      const scope = b.chapters.slice(from, to + 1).map((c) => cut(c.title, 60)).join('、') || b.chapter
      const excerpt = (await readChapter(b, curIdx)).slice(0, 1200)
      const { ok } = await mutate((s) => {
        s.papers.unshift({ id: uid(), bookId: b.id, bookTitle: b.title, scope: cut(scope, 60), at: Date.now(), status: 'pending' })
        s.papers = s.papers.slice(0, 30)
      })
      const prompt = `${t.paperPrompt}\n教材：${b.title}｜范围：${scope}（第 ${from + 1}–${to + 1} 节，共 ${b.chapterCount} 节）｜已学 ${b.done}/${b.chapterCount}${excerpt ? `\n教材片段：\n${excerpt}` : ''}\n\n${quizRuleText(st.settings.interactiveQuiz !== false, true)}`
      notifyPanel('class-books')
      if (!ok) return failSaveToast(event)
      return { insert: prompt.slice(0, 2000), toast: t.paperTitle }
    }

    /**
     * 一键学习画像：纯本地汇总，不打开任何二级页面。
     * 点一次就把整理好的画像文本复制到剪贴板（可粘贴发给老师），并弹出提示；
     * 若当前为空，则填入一段让老师现场提问建立画像的提示词（不自动发送）。
     */
    const quickProfile = async (scope, event) => {
      const st = await load()
      const notes = await loadNotes(scope)
      const t = T(event)
      const weak = st.wrongs.slice(0, 10).map((w) => cut(w.question, 60)).filter(Boolean)
      const lines = [
        `${t.profileHeader}`,
        `- ${t.goal}：${st.profile.goals.slice(0, 5).join('、') || t.emptyCourse}`,
        `- ${t.course}：${st.books.map((b) => `${b.title}（${b.done}/${b.chapterCount}）`).join('、') || t.noBook}`,
        `- ${t.lesson}：已完成 ${st.lessons.filter((l) => l.done).length}/${st.lessons.length}`,
        `- ${t.wrong}（最近）：${(weak.length ? weak : st.profile.weak).slice(0, 5).join('；') || t.emptyWrong}`,
        `- ${t.note}：${notes.length + st.cards.filter((c) => c.kind === 'note').length} 条`,
        st.profile.preferences ? `- ${t.level}与偏好：${cut(st.profile.preferences, 300)}` : '',
      ].filter(Boolean).join('\n')
      const meaningful = st.profile.goals.length || st.books.length || st.lessons.length || st.wrongs.length || st.profile.preferences
      if (meaningful) return { copy: lines, toast: t.profileCopied }
      return { insert: `${t.cardSummary}\n请先问我 3 个简短问题，了解我的学习目标、基础和薄弱点，再给出一份学习画像。`, toast: t.profileSummary }
    }
    // 具体开关只放在插件首页的独立「设置」页签里（导图/故事/状态条 + 胶囊开关折叠框）；
    // 全局 settings.items 里只有一个跳转入口 ai-class-entry（kind=panel）。
    const readToggle = (raw, field) => {
      if (typeof raw === 'boolean') return raw
      if (raw && typeof raw === 'object') {
        if (typeof raw.value === 'boolean') return raw.value
        if (typeof raw[field] === 'boolean') return raw[field]
        if (raw.value && typeof raw.value === 'object' && typeof raw.value[field] === 'boolean') return raw.value[field]
      }
      return undefined
    }
    const outcomeToggle = (field) => async (scope, event) => {
      const st = await load()
      const next = readToggle(event?.value, field) ?? st.outcome[field] !== 'on'
      const { ok } = await mutate((s) => { s.outcome[field] = next ? 'on' : 'off' })
      if (!ok) return failSaveToast(event)
      const t = T(event)
      const patchKey = field === 'mindmap' ? 'mindmapEnabled' : 'storyEnabled'
      return [
        { toast: field === 'mindmap' ? (next ? t.mindmapOn : t.mindmapOff) : (next ? t.storyOn : t.storyOff) },
        { type: 'patch', id: 'class-home', data: { [patchKey]: next } },
      ]
    }
    // 胶囊开关 -> 真正改写 package.json 的 composer.actions（只保留勾选的最多 2 个）。
    // 延迟 2.5 秒批量落盘，避免连续拨动开关时当前点击回调被判失效。
    // 胶囊开关 -> 真正改写 package.json 的 composer.actions（只保留勾选的最多 2 个）。
    // 延迟 2.5 秒批量落盘，避免连续拨动开关时当前点击回调被判失效。
    const PKG_JSON_PATH = process.env.AI_CLASS_TEST_PKG_JSON || fileURLToPath(new URL('../package.json', import.meta.url))
    const CAP_DEFS = [
      { key: 'capProfile', id: 'cap-profile', label: '学习画像', en: 'Learner profile', icon: 'user', handler: (scope, event) => quickProfile(scope, event) },
      { key: 'capQuiz', id: 'cap-quiz', label: '随堂测', en: 'Quiz', icon: 'question' },
      { key: 'capMindmap', id: 'cap-mindmap', label: '记忆导图', en: 'Mind map', icon: 'summary', handler: (scope, event) => ({ insert: T(event).mindmapPrompt }) },
      { key: 'capStory', id: 'cap-story', label: '记忆故事', en: 'Memory story', icon: 'note', handler: (scope, event) => ({ insert: T(event).storyPrompt }) },
    ]
    let manifestLocale = 'zh-CN'
    const buildCapsuleItems = (st) => CAP_DEFS.filter((c) => st.settings[c.key]).slice(0, 2).map((c) => ({
      id: c.id,
      label: String(manifestLocale).startsWith('en') ? c.en : c.label,
      icon: c.icon,
      ...(c.staticEffect ? { effect: c.staticEffect } : {}),
    }))

    // 原子写入 package.json：先写同目录临时文件再 rename，避免桥接读到半截 JSON 导致整包解析失败。
    // 只在内容确实变化时才写盘；胶囊与状态条开关共用同一个合并定时器，防止后写的把先改的覆盖回旧值。
    const atomicWritePkg = (pkgJson) => {
      const content = JSON.stringify(pkgJson, null, 2) + '\n'
      const tmpPath = pathJoin(pathDirname(PKG_JSON_PATH), `.package.${process.pid}.${Date.now()}.tmp`)
      try {
        fsWrite(tmpPath, content, { encoding: 'utf8', mode: 0o600 })
        fsRename(tmpPath, PKG_JSON_PATH)
      } catch {
        fsWrite(PKG_JSON_PATH, content, 'utf8')
      }
    }

    let manifestTimer = null
    const pendingManifestWrites = { capsules: false, strip: false }
    const flushManifestSync = async () => {
      manifestTimer = null
      const wantCaps = pendingManifestWrites.capsules
      const wantStrip = pendingManifestWrites.strip
      pendingManifestWrites.capsules = false
      pendingManifestWrites.strip = false
      try {
        const st = await load()
        const pkgJson = JSON.parse(fsRead(PKG_JSON_PATH, 'utf8'))
        if (!pkgJson?.dshGo?.contributes) return
        let changed = false
        if (wantCaps) {
          const next = buildCapsuleItems(st)
          const cur = pkgJson.dshGo.contributes['composer.actions'] || []
          if (JSON.stringify(cur) !== JSON.stringify(next)) {
            pkgJson.dshGo.contributes['composer.actions'] = next
            changed = true
          }
        }
        if (wantStrip) {
          const target = st.settings.stripNotice !== false ? [{ id: 'class-strip', icon: 'school', panel: 'class-home' }] : []
          const cur = pkgJson.dshGo.contributes['composer.strip'] || []
          if (JSON.stringify(cur) !== JSON.stringify(target)) {
            pkgJson.dshGo.contributes['composer.strip'] = target
            changed = true
          }
        }
        if (changed) atomicWritePkg(pkgJson)
      } catch { /* 文件不可写时保持原清单不变 */ }
    }
    const scheduleManifestSync = (kind) => {
      pendingManifestWrites[kind] = true
      if (manifestTimer) clearTimeout(manifestTimer)
      manifestTimer = setTimeout(() => { void flushManifestSync() }, 2500)
      manifestTimer.unref?.()
    }

    // 统一的随堂测提示词构建器：胶囊 cap-quiz、斜杠命令 cmd-quiz 与首页/试卷库测验共用同一套互动题卡规则
    const buildQuizPrompt = async (scope, event) => {
      const st = await load()
      const q = T(event).quizPrompt
      const topic = cut(event?.value?.topic || event?.value || scope?.draft, 120)
      const extra = topic ? `\n出题范围/主题：${topic}` : ''
      const rule = st.settings.interactiveQuiz !== false ? quizRuleText(true, false) : ''
      return { insert: `${q}${extra}\n\n${rule}`.slice(0, 2000) }
    }
    for (const def of CAP_DEFS) {
      if (def.handler) api.on(def.id, def.handler)
    }
    api.on('cap-quiz', buildQuizPrompt)
    const capsuleToggle = (key) => async (scope, event) => {
      manifestLocale = event?.locale || 'zh-CN'
      const st = await load()
      const cur = !!st.settings[key]
      const next = readToggle(event?.value, key) ?? !cur
      if (next && !cur) {
        const count = ['capProfile', 'capQuiz', 'capMindmap', 'capStory'].filter((k) => st.settings[k]).length
        if (count >= 2) {
          const t = T(event)
          return { toast: t.capsuleFullToast, type: 'patch', id: 'class-home', data: { [key]: false } }
        }
      }
      const { ok } = await mutate((s) => { s.settings[key] = next })
      if (!ok) return failSaveToast(event)
      scheduleManifestSync('capsules')
      notifyPanel('class-home')
      return { type: 'patch', id: 'class-home', data: { [key]: next } }
    }
    // 状态条横幅通知开关：切换时主动重推所有在线状态条 feed，立即显示或隐藏。
    const stripPushers = new Set()
    const stripNoticeToggle = () => async (scope, event) => {
      const st = await load()
      const next = readToggle(event?.value, 'stripNotice') ?? (st.settings.stripNotice === false)
      const { ok } = await mutate((s) => { s.settings.stripNotice = next })
      if (!ok) return failSaveToast(event)
      for (const pushStrip of [...stripPushers]) pushStrip()
      scheduleManifestSync('strip')
      notifyPanel('class-home')
      return { type: 'patch', id: 'class-home', data: { stripNoticeEnabled: next } }
    }

    /**
     * 教学完成判定（思维导图 / 记忆故事自动触发）：
     * - 说明：原生 turn.completed 事件只带 scope/reason/usage，不含回复正文，
     *   因此靠 onBeforeSend 记录用户输入 + 教学轮次来推断，而非解析老师回复。
     * - 未开启任何选项时直接返回 { allow: true }，不记录、不判定、不消耗 token。
     * - 触发条件：至少两轮教学提问、没有待答题、用户明确收尾（如「讲完了」「懂了」）。
     * - 触发方式：onEvent 返回值不会被执行，因此只在状态条短暂显示一句提醒（约 6 秒后恢复），
     *   用户点胶囊或面板按钮手动生成，绝不自动发送。
     */
    const pending = new Map()
    const teaching = new Map()
    api.onBeforeSend((req) => {
      const sid = req?.scope?.sessionId
      const text = String(req?.text ?? '').trim()
      if (sid && text.startsWith('[dsh-ui reply]')) {
        // 用户在互动选项卡上点选后发回的消息：算作课堂互动推进，不重置教学轮次，也不当成「学完收尾」
        const prev = teaching.get(sid) || { turns: 0, asked: false }
        teaching.set(sid, { turns: prev.turns + 1, asked: false, at: Date.now() })
        return { allow: true }
      }
      if (sid && text && !text.startsWith('/')) {
        pending.set(sid, { text: text.slice(0, 300), at: Date.now() })
        if (pending.size > 128) {
          const oldest = pending.keys().next().value
          pending.delete(oldest)
        }
        const st = cached || memory
        if (st.outcome.mindmap === 'off' && st.outcome.story === 'off') return { allow: true }
        const t = T(req)
        const isRecap = /(思维导图|脑图|记忆故事|故事记忆|mind ?map|memory story)/i.test(text)
        const isQuizOrPaper = /(小测|测验|试卷|出题|批改|练习|quiz|exam)/i.test(text)
        const isQuestion = /[?？]$/.test(text) || /^(什么是|为什么|怎么|如何|能不能|可以|请问|what|why|how)/i.test(text)
        const isTeaching = /(讲|教|解释|学习|学一下|弄懂|理解|帮我|步骤|推导|例题|概念|这一节|这一章|开始|继续|讲解|explain|teach|learn)/i.test(text)
        if (isTeaching || (isQuizOrPaper && !isRecap)) {
          const prev = teaching.get(sid) || { turns: 0, asked: false }
          teaching.set(sid, { turns: prev.turns + 1, asked: false, at: Date.now() })
        } else if (isRecap) {
          teaching.delete(sid)
        } else if (isQuestion && teaching.has(sid)) {
          const prev = teaching.get(sid)
          teaching.set(sid, { ...prev, asked: true })
        }
      }
      return { allow: true }
    })
    const stripEnabledCached = () => (cached ? cached.settings.stripNotice !== false : true)
    const stripTips = new Set()
    // 状态条：当前进度与今日待复习；stripNotice 关闭时 emit(null) 让状态条隐藏。
    const tipTimers = new Set()
    api.strip('class-strip', async (scope, emit, caps) => {
      if (disposed) return () => {}
      const pushStrip = async () => {
        const st = await load()
        if (st.settings.stripNotice === false) { emit(null); return }
        const done = st.lessons.filter((l) => l.done).length
        const due = dueItems(st, Date.now()).length
        const en = caps?.locale?.startsWith('en')
        const text = en
          ? `Class ${done}/${st.lessons.length} · Due ${due}`
          : `课时 ${done}/${st.lessons.length} · 待复习 ${due}`
        emit({ text: cut(text, MAX_STRIP), icon: 'school', tone: due > 0 ? 'warn' : 'good' })
      }
      const pushTip = (msg) => {
        if (!stripEnabledCached()) return
        emit({ text: cut(msg, MAX_STRIP), icon: 'lightbulb', tone: 'good' })
      }
      stripTips.add(pushTip)
      await pushStrip()
      stripPushers.add(pushStrip)
      return () => { stripPushers.delete(pushStrip); stripTips.delete(pushTip) }
    })

    // 四个原生面板：首页总览（含设置页签）/ 课程与课时（三层视图）/ 练习与错题 / 试卷库（不含画像面板）。
    // view 只描述组件树，data 用 { $: 'data.xxx' } 绑定推送值，actions 处理面板内点按。
    api.panel('class-home', {
      view: (scope, caps) => {
        const t = T(caps)
        return {
          v: 2,
          type: 'stack',
          title: t.aiClass,
          accent: 'teal',
          children: [{
            type: 'tabs',
            items: [
              {
                label: t.overviewTab,
                children: [
                  { type: 'metric', label: t.course, value: { $: 'data.courses' }, tone: 'info' },
                  { type: 'row', children: [
                    { type: 'metric', label: t.lesson, value: { $: 'data.lessons' } },
                    { type: 'metric', label: t.wrong, value: { $: 'data.wrongs' }, tone: 'warn' },
                  ] },
                  { type: 'metric', label: t.bookPick, value: { $: 'data.books' }, tone: 'good' },
                  { type: 'progress', label: t.progress, value: { $: 'data.done' }, max: { $: 'data.lessons' } },
                  { type: 'callout', text: { $: 'data.dueText' }, tone: { $: 'data.dueTone' } },
                  { type: 'list', items: { $: 'data.boardList' } },
                  { type: 'actions', items: [
                    { label: t.course, action: 'goLessons', icon: 'book' },
                    { label: t.goPapers, action: 'goPapers', icon: 'question' },
                    { label: t.profileSummary, action: 'quickProfile', icon: 'user' },
                    { label: t.today, action: 'goReview', icon: 'todo' },
                  ] },
                ],
              },
              {
                label: t.settingsTab,
                children: [
                  { type: 'toggle', label: t.mindmapLabel, bind: 'data.mindmapEnabled', onChange: 'toggleMindmap' },
                  { type: 'text', text: t.mindmapSub, tone: 'muted' },
                  { type: 'toggle', label: t.storyLabel, bind: 'data.storyEnabled', onChange: 'toggleStory' },
                  { type: 'text', text: t.storySub, tone: 'muted' },
                  { type: 'toggle', label: t.stripNoticeLabel, bind: 'data.stripNoticeEnabled', onChange: 'toggleStripNotice' },
                  { type: 'toggle', label: t.interactiveQuizLabel, bind: 'data.interactiveQuizEnabled', onChange: 'toggleInteractiveQuiz' },
                  { type: 'text', text: t.interactiveQuizSub, tone: 'muted' },
                  { type: 'toggle', label: t.classModeLabel, bind: 'data.classModeEnabled', onChange: 'toggleClassMode' },
                  { type: 'text', text: t.classModeSub, tone: 'muted' },
                  { type: 'collapsible', label: t.capsuleGroup, expanded: false, children: [
                    { type: 'toggle', label: t.capProfileLabel, bind: 'data.capProfile', onChange: 'toggleCapProfile' },
                    { type: 'toggle', label: t.capQuizLabel, bind: 'data.capQuiz', onChange: 'toggleCapQuiz' },
                    { type: 'toggle', label: t.capMindmapLabel, bind: 'data.capMindmap', onChange: 'toggleCapMindmap' },
                    { type: 'toggle', label: t.capStoryLabel, bind: 'data.capStory', onChange: 'toggleCapStory' },
                    { type: 'text', text: t.capsuleHint, tone: 'muted' },
                  ] },
                ],
              },
            ],
          }],
        }
      },
      data: (scope, emit, caps) => {
        const tick = async () => {
          const st = await load()
          const done = st.lessons.filter((l) => l.done).length
          const due = dueItems(st, Date.now()).length
          const t = T(caps)
          emitSafe(emit, {
            courses: st.courses.length,
            lessons: st.lessons.length,
            done,
            wrongs: st.wrongs.length,
            books: st.books.length,
            mindmapEnabled: st.outcome.mindmap === 'on',
            storyEnabled: st.outcome.story === 'on',
            stripNoticeEnabled: st.settings.stripNotice !== false,
            interactiveQuizEnabled: st.settings.interactiveQuiz !== false,
            classModeEnabled: st.settings.classMode !== false,
            capProfile: st.settings.capProfile === true,
            capQuiz: st.settings.capQuiz === true,
            capMindmap: st.settings.capMindmap === true,
            capStory: st.settings.capStory === true,
            dueText: due > 0 ? `${t.today} ${due} ${t.due}` : t.emptyReview,
            dueTone: due > 0 ? 'warn' : 'good',
            boardList: Object.entries(st.blocks || {}).slice(0, 8).map(([key, b]) => ({
              title: cut(b.title, 40),
              subtitle: t.cardExplain,
              trailing: '复习 ›',
              action: { id: 'openBoard', args: { id: key } },
            })),
          })
        }
        return registerPanelTick('class-home', tick)
      },
      actions: {
        goReview: () => ({ open: 'panel:class-review' }),
        goLessons: () => ({ open: 'panel:class-lessons' }),
        goPapers: () => ({ open: 'panel:class-books' }),
        quickProfile: (scope, event) => quickProfile(scope, event),
        toggleMindmap: outcomeToggle('mindmap'),
        toggleStory: outcomeToggle('story'),
        toggleStripNotice: stripNoticeToggle(),
        toggleClassMode: async (scope, event) => {
          const st = await load()
          const next = readToggle(event?.value, 'classMode') ?? (st.settings.classMode === false)
          const { ok } = await mutate((s) => { s.settings.classMode = next })
          if (!ok) return failSaveToast(event)
          notifyPanel('class-home')
          return [
            { toast: next ? T(event).classModeOn : T(event).classModeOff },
            { type: 'patch', id: 'class-home', data: { classModeEnabled: next } },
          ]
        },
        toggleInteractiveQuiz: async (scope, event) => {
          const st = await load()
          const next = readToggle(event?.value, 'interactiveQuiz') ?? (st.settings.interactiveQuiz === false)
          const { ok } = await mutate((s) => { s.settings.interactiveQuiz = next })
          if (!ok) return failSaveToast(event)
          notifyPanel('class-home')
          return [
            { toast: next ? T(event).quizModeOn : T(event).quizModeOff },
            { type: 'patch', id: 'class-home', data: { interactiveQuizEnabled: next } },
          ]
        },
        toggleCapProfile: capsuleToggle('capProfile'),
        toggleCapQuiz: capsuleToggle('capQuiz'),
        toggleCapMindmap: capsuleToggle('capMindmap'),
        toggleCapStory: capsuleToggle('capStory'),
        openBoard: async (scope, event) => {
          const id = event?.value?.id
          const st = await load()
          const block = st?.blocks?.[id]
          return block?.title
            ? { insert: `${T(event).explainPrompt}${block.title}` }
            : { toast: T(event).noContent }
        },
      },
    })

    const lessonsPanelDef = {
      view: (scope, caps) => {
        rememberCaps(caps)
        const t = T(caps)
        const canPick = caps?.features?.includes('files')
        const nav = navOf(scope)
        if (nav.mode === 'lesson') {
          return {
            v: 2,
            type: 'stack',
            title: t.lesson,
            accent: 'teal',
            children: [
              { type: 'actions', items: [
                { label: t.backCourse, action: { id: 'backCourse', args: { $: 'data.courseArgs' } } },
                { label: t.backToList, action: 'backCourses' },
              ] },
              { type: 'text', text: { $: 'data.lessonTitle' }, style: { size: 'title', weight: 'bold' } },
              { type: 'text', text: { $: 'data.lessonSub' }, tone: 'muted' },
              { type: 'callout', text: { $: 'data.lessonBookInfo' }, tone: 'info' },
              { type: 'text', text: { $: 'data.lessonExcerpt' } },
              { type: 'actions', items: [
                { label: t.teachLesson, action: { id: 'teachLesson', args: { $: 'data.lessonArgs' } }, icon: 'school' },
                { label: t.practice, action: { id: 'practiceOneLesson', args: { $: 'data.lessonArgs' } }, icon: 'refresh' },
                { label: { $: 'data.markDoneToggle' }, action: { id: 'toggleLessonDone', args: { $: 'data.lessonArgs' } }, icon: 'check' },
              ] },
              { type: 'text', text: t.stylePromptLabel, tone: 'muted' },
              { type: 'actions', items: [
                { label: t.styleAnalogy, action: 'restyleAnalogy' },
                { label: t.styleExample, action: 'restyleExample' },
                { label: t.styleSimple, action: 'restyleSimple' },
                { label: t.styleDeep, action: 'restyleDeep' },
              ] },
            ],
          }
        }
        if (nav.mode === 'course') {
          return {
            v: 2,
            type: 'stack',
            title: t.course,
            accent: 'teal',
            children: [
              { type: 'actions', items: [{ label: t.backCourses, action: 'backCourses' }] },
              { type: 'text', text: { $: 'data.courseName' }, style: { size: 'title', weight: 'bold' } },
              { type: 'progress', label: t.progress, value: { $: 'data.done' }, max: { $: 'data.total' }, caption: { $: 'data.pct' } },
              { type: 'callout', text: { $: 'data.bookSummary' }, tone: { $: 'data.bookTone' } },
              { type: 'callout', text: { $: 'data.classStatusText' }, tone: { $: 'data.classStatusTone' } },
              { type: 'actions', items: [
                { label: t.enterClass, action: 'openClassSession', icon: 'school' },
                { label: t.restartClass, action: 'restartClassSession', icon: 'refresh' },
              ] },
              { type: 'actions', items: [
                { label: t.assessCourse, action: 'assessCourse', icon: 'question' },
                { label: t.cheatSheet, action: 'cheatSheet', icon: 'note' },
                { label: t.paperCourse, action: 'paperCourse', icon: 'document' },
              ] },
              { type: 'actions', items: [
                { label: t.courseMindmap, action: 'courseMindmap', icon: 'diagram' },
                { label: t.practiceCourse, action: 'practiceCourse', icon: 'refresh' },
              ] },
              { type: 'text', text: { $: 'data.missingText' }, tone: { $: 'data.missingTone' } },
              { type: 'actions', items: [
                { label: t.fillChapters, action: 'fillChapters', icon: 'add' },
                { label: t.syncBookDone, action: 'advanceBook', icon: 'play' },
              ] },
              { type: 'collapsible', label: t.linkBook, expanded: false, children: [
                { type: 'text', text: t.selectBookPh, tone: 'muted' },
                { type: 'list', items: { $: 'data.bookLinkList' } },
              ] },
              { type: 'text', text: t.lessonOutline, style: { size: 'title', weight: 'bold' } },
              { type: 'list', items: { $: 'data.lessonList' } },
              { type: 'form', label: t.addLesson, submit: 'addLesson', submitLabel: t.confirmAdd, children: [
                { type: 'textField', label: t.lesson, bind: 'data.draftLesson', maxLength: 200, placeholder: t.noTopic },
              ] },
              { type: 'collapsible', label: t.delCourse, expanded: false, children: [
                { type: 'text', text: t.delBookHint, tone: 'muted' },
                { type: 'confirm', id: 'confirmRemoveCourse', confirmLabel: t.del, cancelLabel: t.cancel },
              ] },
              { type: 'collapsible', label: t.delBookConfirm, expanded: false, children: [
                { type: 'text', text: t.confirmDelBook, tone: 'muted' },
                { type: 'confirm', id: 'confirmRemoveBook', confirmLabel: t.del, cancelLabel: t.cancel },
              ] },
            ],
          }
        }
        return {
          v: 2,
          type: 'stack',
          title: t.courseListTitle,
          accent: 'teal',
          children: [
            { type: 'list', items: { $: 'data.courseList' } },
            { type: 'text', text: { $: 'data.importText' }, tone: 'info' },
            { type: 'collapsible', label: t.importBook, expanded: false, children: [
              { type: 'text', text: t.importBookHint, tone: 'muted' },
              ...(canPick
                ? [{ type: 'actions', items: [{ label: t.importBook, action: 'pickBook', icon: 'document' }] }]
                : []),
            ] },
            { type: 'collapsible', label: t.pasteBuildCourse, expanded: false, children: [
              { type: 'text', text: t.pasteTipShort, tone: 'muted' },
              { type: 'form', label: t.bookPaste, submit: 'importPasteBook', submitLabel: t.pasteBuildSubmit, children: [
                { type: 'textField', label: t.bookTitle, bind: 'data.draftBookTitle', maxLength: 80, placeholder: t.bookTitle },
                { type: 'textField', label: t.bookPaste, bind: 'data.draftBookText', multiline: true, maxLength: 900, placeholder: t.pasteTipShort },
              ] },
            ] },
            { type: 'form', label: t.newCourse, submit: 'addCourse', submitLabel: t.confirmCreate, children: [
              { type: 'textField', label: t.course, bind: 'data.draftCourse', maxLength: COURSE_TITLE_MAX, placeholder: t.newCoursePh },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const nav = navOf(scope)
        const tick = async () => {
          const st = await load()
          const t = T(caps)
          if (nav.mode === 'lesson') {
            const l = st.lessons.find((x) => x.id === nav.lessonId)
            let course = l ? st.courses.find((c) => c.id === l.courseId) : null
            if (!l) {
              course = st.courses.find((c) => c.id === nav.courseId) || null
              nav.mode = course ? 'course' : 'list'
              nav.lessonId = null
              nav.courseId = course?.id || null
            } else {
              const book = l.bookChapterIndex >= 0 ? st.books.find((b) => b.id === course?.bookId) : null
              const ch = book && Array.isArray(book.chapters) && l.bookChapterIndex < book.chapters.length ? book.chapters[l.bookChapterIndex] : null
              const body = book && ch ? await readChapter(book, l.bookChapterIndex) : ''
              const linkedText = book
                ? `关联教材：${book.title} · 第 ${l.bookChapterIndex + 1}/${book.chapterCount} 节${ch?.title ? `「${ch.title}」` : ''}`
                : t.noLinkedChapter
              emitSafe(emit, {
                courseId: course?.id || '',
                courseArgs: { id: course?.id || '' },
                lessonArgs: { id: l.id },
                lessonId: l.id,
                lessonTitle: cut(l.title, 60),
                lessonSub: `${course?.title || ''} · ${l.done ? t.mastered : t.notStudied}`,
                markDoneToggle: l.done ? t.markUndo : t.markDone,
                lessonBookInfo: linkedText,
                lessonExcerpt: body ? cut(body, 600) + (body.length > 600 ? '…' : '') : '',
              })
              return
            }
          }
          if (nav.mode === 'course') {
            const course = st.courses.find((c) => c.id === nav.courseId)
            if (!course) { nav.mode = 'list'; nav.courseId = null; nav.lessonId = null }
            else {
              const lessons = st.lessons.filter((l) => l.courseId === course.id)
              const done = lessons.filter((l) => l.done).length
              const book = st.books.find((b) => b.id === course.bookId)
              const covered = new Set(lessons.filter((l) => l.bookChapterIndex >= 0).map((l) => l.bookChapterIndex))
              const missing = book && Array.isArray(book.chapters) ? Math.max(0, book.chapters.length - covered.size) : 0
              emitSafe(emit, {
                courseId: course.id,
                courseName: cut(course.title, COURSE_TITLE_MAX),
                done,
                total: lessons.length,
                pct: lessons.length ? `${Math.round(done * 100 / lessons.length)}%` : '0%',
                bookSummary: book
                  ? `教材：${book.title}（已读 ${book.done}/${book.chapterCount} 节）`
                  : t.noCourseBook,
                bookTone: book ? 'info' : 'warn',
                classStatusText: courseClassAvailable() ? (st.courseClass?.[course.id] ? t.classBoundTip : t.classUnboundTip) : t.useClassroomPresetHint,
                classStatusTone: st.courseClass?.[course.id] ? 'good' : 'info',
                missingText: book
                  ? (missing > 0 ? `目录查漏：还有 ${missing} 节教材内容未排进课时` : `目录查漏：${book.chapterCount} 节教材已全部排进课程`)
                  : '',
                missingTone: missing > 0 ? 'warn' : 'good',
                lessonList: lessons.slice(0, 40).map((l) => ({
                  title: cut(l.title, 40),
                  subtitle: l.bookChapterIndex >= 0
                    ? `${t.mappedLesson} · ${l.done ? t.mastered : t.notStudied}`
                    : (l.done ? t.mastered : t.notStudied),
                  trailing: l.done ? '✓ ›' : '›',
                  action: { id: 'openLesson', args: { id: l.id } },
                })),
                bookLinkList: [{
                  title: course.bookId ? t.unlinkBookLabel : t.selectBookPh,
                  subtitle: course.bookId ? t.noLinkedChapter : t.selectBookPh,
                  action: { id: 'linkBookToCourse', args: { bookId: '' } },
                }].concat(st.books.slice(0, 8).map((b) => ({
                  title: cut(b.title, 28),
                  subtitle: b.id === course.bookId ? t.mastered : `${b.done}/${b.chapterCount}`,
                  trailing: b.id === course.bookId ? '✓' : '›',
                  action: { id: 'linkBookToCourse', args: { bookId: b.id } },
                }))),
                draftLesson: '',
              })
              return
            }
          }
          emitSafe(emit, {
            courseList: st.courses.slice(0, 40).map((c) => {
              const ls = st.lessons.filter((l) => l.courseId === c.id)
              const book = st.books.find((b) => b.id === c.bookId)
              return {
                title: cut(c.title, COURSE_TITLE_MAX),
                subtitle: `${ls.filter((l) => l.done).length}/${ls.length} ${t.courseLessonsUnit}${book ? ' · ' + cut(book.title, 18) : ''}`,
                trailing: t.openCourse,
                action: { id: 'openCourse', args: { id: c.id } },
              }
            }),
            importText: importStatus ? cut(importStatus.text, 80) : '',
            importHasText: Boolean(importStatus),
            draftCourse: '',
            draftBookTitle: '',
            draftBookText: '',
          })
        }
        return registerPanelTick('class-lessons', tick)
      },
      actions: {
        dismissImport: () => {
          importStatus = null
          notifyPanel('class-lessons')
          return null
        },
        openCourse: (scope, event) => {
          const id = event?.value?.id
          if (!id) return null
          const nav = navOf(scope)
          nav.mode = 'course'
          nav.courseId = id
          nav.lessonId = null
          notifyPanel('class-lessons')
          return { refresh: true }
        },
        backCourses: (scope) => {
          const nav = navOf(scope)
          nav.mode = 'list'
          nav.courseId = null
          nav.lessonId = null
          notifyPanel('class-lessons')
          return { refresh: true }
        },
        backCourse: (scope, event) => {
          const nav = navOf(scope)
          const cid = event?.value?.id || nav.courseId
          nav.mode = cid ? 'course' : 'list'
          nav.courseId = cid || null
          nav.lessonId = null
          notifyPanel('class-lessons')
          return { refresh: true }
        },
        openLesson: (scope, event) => {
          const id = event?.value?.id
          if (!id) return null
          const nav = navOf(scope)
          nav.mode = 'lesson'
          nav.lessonId = id
          notifyPanel('class-lessons')
          return { refresh: true }
        },
        addCourse: async (scope, event) => {
          const title = cut(event?.value?.draftCourse, COURSE_TITLE_MAX)
          const t = T(event)
          if (!title) return { toast: t.noTitle }
          let newId = ''
          const { ok } = await mutate((st) => {
            newId = uid()
            st.courses.unshift({ id: newId, title, bookId: '', createdAt: Date.now() })
            st.courses = st.courses.slice(0, 40)
            st.profile.goals.unshift(title)
            st.profile.goals = st.profile.goals.slice(0, 30)
            st.profile.updatedAt = Date.now()
          })
          if (!ok) return failSaveToast(event)
          const nav = navOf(scope)
          nav.mode = 'course'
          nav.courseId = newId
          nav.lessonId = null
          notifyPanel('class-lessons')
          notifyPanel('class-home')
          return { toast: t.saved, refresh: true }
        },
        confirmRemoveCourse: async (scope, event) => {
          if (event?.value && event.value.confirmed === false) return null
          const t = T(event)
          const cid = resolveCourseId(scope, event)
          if (!cid) return { toast: t.noCourse }
          const { ok } = await mutate((st) => {
            st.courses = st.courses.filter((c) => c.id !== cid)
            st.lessons = st.lessons.filter((l) => l.courseId !== cid)
          })
          const nav = navOf(scope)
          nav.mode = 'list'
          nav.courseId = null
          nav.lessonId = null
          notifyPanel('class-lessons')
          notifyPanel('class-home')
          if (!ok) return failSaveToast(event)
          return { toast: t.removed, refresh: true }
        },
        removeCourse: (scope, event) => lessonsPanelDef.actions.confirmRemoveCourse(scope, event),
        removeBook: async (scope, event) => {
          if (event?.value && event.value.confirmed === false) return null
          const t = T(event)
          const bookId = typeof (event?.value?.bookId || event?.value?.id) === 'string' ? (event.value.bookId || event.value.id) : ''
          if (!bookId) return { toast: t.noBook }
          const r = await dropBook(bookId)
          if (r.ok === false) return failSaveToast(event)
          return { toast: t.removed, refresh: true }
        },
        confirmRemoveBook: async (scope, event) => {
          if (event?.value && event.value.confirmed === false) return null
          const t = T(event)
          const st = await load()
          const cid = resolveCourseId(scope, event)
          const course = st.courses.find((c) => c.id === cid)
          const bookId = (typeof event?.value?.bookId === 'string' && event.value.bookId) ? event.value.bookId : (course?.bookId || '')
          if (!bookId) return { toast: t.noBook }
          const r = await dropBook(bookId)
          if (r.ok === false) return failSaveToast(event)
          notifyPanel('class-lessons')
          return { toast: t.removed, refresh: true }
        },
        linkBookToCourse: async (scope, event) => {
          const t = T(event)
          const rawVal = event?.value?.bookId ?? event?.value?.linkBookSelect ?? event?.value?.draftLinkBookId
          const bookId = typeof rawVal === 'string' ? rawVal.trim() : ''
          const cid = resolveCourseId(scope, event)
          if (!cid) return { toast: t.noCourse }
          const { ok } = await mutate((st) => {
            const c = st.courses.find((x) => x.id === cid)
            if (!c) return
            for (const l of st.lessons) if (l.courseId === cid && l.bookChapterIndex >= 0) l.bookChapterIndex = -1
            c.bookId = ''
            if (bookId) {
              const book = st.books.find((b) => b.id === bookId)
              if (!book) return
              c.bookId = bookId
              syncBookLessons(st, book, cid)
            }
          })
          if (!ok) return failSaveToast(event)
          notifyPanel('class-lessons')
          notifyPanel('class-books')
          return { toast: bookId ? t.added : t.removed, refresh: true }
        },
        addLesson: async (scope, event) => {
          const title = cut(event?.value?.draftLesson, 80)
          const cid = resolveCourseId(scope, event)
          const t = T(event)
          if (!title) return { toast: t.noTopic }
          if (!cid) return { toast: t.noCourse }
          const { ok } = await mutate((st) => {
            if (!st.courses.some((c) => c.id === cid)) return
            st.lessons.push({ id: uid(), courseId: cid, title, done: false, createdAt: Date.now(), bookChapterIndex: -1 })
          })
          notifyPanel('class-lessons')
          if (!ok) return failSaveToast(event)
          return { toast: t.added }
        },
        toggleLessonDone: async (scope, event) => {
          const lid = resolveLessonId(scope, event)
          const t = T(event)
          if (!lid) return { toast: t.lessonNotFound }
          let found = false
          const { ok } = await mutate((st) => {
            const l = st.lessons.find((x) => x.id === lid)
            if (!l) return
            found = true
            l.done = !l.done
            const course = st.courses.find((c) => c.id === l.courseId)
            const b = course && st.books.find((x) => x.id === course.bookId)
            if (b && l.bookChapterIndex >= 0 && Array.isArray(b.chapters)) {
              const courseIds = new Set(st.courses.filter((c) => c.bookId === b.id).map((c) => c.id))
              const originalDone = b.done || 0
              const doneIndices = []
              for (let i = 0; i < b.chapterCount; i++) {
                const lsForCh = st.lessons.filter((x) => courseIds.has(x.courseId) && x.bookChapterIndex === i)
                if (lsForCh.length ? lsForCh.some((x) => x.done) : i < originalDone) doneIndices.push(i)
              }
              b.done = Math.min(b.chapterCount, doneIndices.length)
              const firstUndone = b.chapters.findIndex((_, i) => !doneIndices.includes(i))
              b.chapterIndex = b.chapterCount > 0 ? (firstUndone >= 0 ? firstUndone : b.chapterCount - 1) : 0
              if (b.done >= b.chapterCount && b.chapterCount > 0) {
                b.chapterIndex = b.chapterCount - 1
                b.status = 'done'
                b.nextAt = 0
              } else {
                if (b.status === 'done') b.status = 'active'
                b.nextAt = b.nextAt || Date.now() + DAY
              }
              b.chapter = b.chapters[b.chapterIndex]?.title || b.title
              b.lastAt = Date.now()
            }
          })
          if (!found) return { toast: t.lessonNotFound }
          notifyPanel('class-lessons')
          notifyPanel('class-review')
          notifyPanel('class-home')
          if (!ok) return failSaveToast(event)
          return { refresh: true }
        },
        practiceOneLesson: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const lid = resolveLessonId(scope, event)
          const l = st.lessons.find((x) => x.id === lid)
          if (!l) return { toast: t.lessonNotFound }
          const course = st.courses.find((c) => c.id === l.courseId)
          let excerpt = ''
          const book = st.books.find((b) => b.id === course?.bookId)
          if (book && l.bookChapterIndex >= 0) excerpt = (await readChapter(book, l.bookChapterIndex)).slice(0, 1200)
          const rule = st.settings.interactiveQuiz !== false ? quizRuleText(true, false) : `【文字练习模式】${'只给题目不给答案，等我文字作答后逐题批改。'}`
          const body = `${t.practiceTopic}${course ? course.title + ' · ' : ''}${l.title}${excerpt ? `\n教材原文参考：\n${excerpt}` : ''}\n\n${rule}`.slice(0, 2000)
          if (st.settings.classMode !== false && course && courseClassAvailable()) {
            const r = await launchOrSendToClass(course.id, body, event)
            return finishClassAction(r, event)
          }
          return { insert: body }
        },
        teachLesson: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const lid = resolveLessonId(scope, event)
          const l = st.lessons.find((x) => x.id === lid)
          if (!l) return { toast: t.lessonNotFound }
          const course = st.courses.find((c) => c.id === l.courseId)
          let excerpt = ''
          const book = st.books.find((b) => b.id === course?.bookId)
          if (book && l.bookChapterIndex >= 0) excerpt = (await readChapter(book, l.bookChapterIndex)).slice(0, 1500)
          const rule = st.settings.interactiveQuiz !== false ? '\n请用原生 quiz 卡片出最后的小测题（不要在正文写答案），最后用 options 卡问我是否听懂、要不要再来一题。' : ''
          const body = `${t.teachPrompt}${l.title}（来自课程「${course?.title || ''}」）${excerpt ? `\n请优先结合以下教材原文讲解：\n${excerpt}` : ''}${rule}`.slice(0, 2000)
          if (st.settings.classMode !== false && course && courseClassAvailable()) {
            const r = await launchOrSendToClass(course.id, body, event)
            return finishClassAction(r, event)
          }
          return { insert: body }
        },
        restyleAnalogy: (scope, event) => ({ insert: `${T(event).restylePrompt}打比方（用生活里的例子类比）` }),
        restyleExample: (scope, event) => ({ insert: `${T(event).restylePrompt}多举 2 个具体例题` }),
        restyleSimple: (scope, event) => ({ insert: `${T(event).restylePrompt}讲得更简单、少术语` }),
        restyleDeep: (scope, event) => ({ insert: `${T(event).restylePrompt}讲深一点，补充原理与推导` }),

        assessCourse: (scope, event) => runCourseClassAction(scope, event, async (st, course, t) => {
          const ctxInfo = await buildCourseContext(st, course)
          const rule = st.settings.interactiveQuiz !== false ? quizRuleText(true, false) : ''
          return `${t.assessPrompt}${course.title}\n大纲：${ctxInfo.titles || course.title}${rule ? '\n\n' + rule : ''}`.slice(0, 2000)
        }),
        cheatSheet: (scope, event) => runCourseClassAction(scope, event, async (st, course, t) => {
          const ctxInfo = await buildCourseContext(st, course)
          return `${t.cheatPrompt}${course.title}\n大纲：${ctxInfo.titles || course.title}${ctxInfo.excerpt ? `\n${ctxInfo.excerpt}` : ''}`.slice(0, 2000)
        }),
        courseMindmap: (scope, event) => runCourseClassAction(scope, event, async (st, course, t) => {
          const ctxInfo = await buildCourseContext(st, course)
          return `${t.courseMindmapPrompt}${course.title}\n大纲：${ctxInfo.titles || course.title}`.slice(0, 2000)
        }),
        practiceCourse: (scope, event) => runCourseClassAction(scope, event, async (st, course, t) => {
          const ctxInfo = await buildCourseContext(st, course)
          const weak = st.wrongs.slice(0, 5).map((w) => cut(w.question, 60)).join('；')
          const rule = st.settings.interactiveQuiz !== false ? quizRuleText(true, false) : ''
          return `${t.practiceTopic}${course.title} 综合复习（覆盖：${ctxInfo.titles}）${weak ? `\n请优先融入以下薄弱错题知识点：${weak}` : ''}${rule ? '\n\n' + rule : ''}`.slice(0, 2000)
        }),
        paperCourse: (scope, event) => runCourseClassAction(scope, event, async (st, course, t) => {
          const ctxInfo = await buildCourseContext(st, course)
          return `${t.paperPrompt}\n课程：${course.title}｜课时范围：${ctxInfo.titles || course.title}（共 ${ctxInfo.lessonCount} 讲）${ctxInfo.excerpt ? `\n${ctxInfo.excerpt}` : ''}\n\n${quizRuleText(st.settings.interactiveQuiz !== false, true)}`.slice(0, 2000)
        }),
        openClassSession: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const cid = resolveCourseId(scope, event)
          const sid = st.courseClass?.[cid]
          if (!sid) {
            const course = st.courses.find((c) => c.id === cid)
            if (!course) return { toast: t.noCourse }
            const r = await launchOrSendToClass(cid, `${t.assessPrompt}${course.title}`, event)
            return finishClassAction(r, event)
          }
          return { type: 'open', page: 'session', params: { sessionId: sid } }
        },
        restartClassSession: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const cid = resolveCourseId(scope, event)
          const course = st.courses.find((c) => c.id === cid)
          if (!course) return { toast: t.noCourse }
          if (!courseClassAvailable()) return { toast: t.classModeOff }
          const r = await launchOrSendToClass(cid, `请重新开始这门课「${course.title}」的系统教学：先用 1 句话欢迎我并介绍这节课的安排，再开始第 1 讲的互动精讲。`, event, { forceNew: true, includeBriefing: true })
          return finishClassAction(r, event)
        },
        fillChapters: async (scope, event) => {
          const t = T(event)
          const cid = resolveCourseId(scope, event)
          if (!cid) return { toast: t.noCourse }
          let added = 0
          const { ok } = await mutate((st) => {
            const course = st.courses.find((c) => c.id === cid)
            const book = st.books.find((b) => b.id === course?.bookId)
            if (book) added = syncBookLessons(st, book, cid)
          })
          notifyPanel('class-lessons')
          if (!ok) return failSaveToast(event)
          return { toast: added ? `${t.added} ${added}` : t.noMissing, refresh: true }
        },
        advanceBook: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const course = st.courses.find((c) => c.id === resolveCourseId(scope, event))
          return course?.bookId ? advanceBook(course.bookId, event) : { toast: t.noBook }
        },
        pickBook: () => ({ type: 'pickFile', action: 'import-textbook', maxFiles: 4 }),
        'import-textbook': async (scope, event) => handlePick(scope, event),
        importPasteBook: async (scope, event) => {
          const t = T(event)
          const rawText = event?.value?.draftBookText
          const rawTitle = event?.value?.draftBookTitle
          const bodyLen = Buffer.byteLength(String(rawText || ''), 'utf8')
          if (bodyLen > INVOKE_VALUE_BYTES - 600) return { toast: t.pasteTooLong }
          const r = await addBook(cut(rawTitle, 80), rawText, event)
          const st = await load()
          if (r?.open && st.courses[0]) {
            const nav = navOf(scope)
            nav.mode = 'course'
            nav.courseId = st.courses[0].id
            nav.lessonId = null
            notifyPanel('class-lessons')
            return { toast: r.toast, refresh: true }
          }
          notifyPanel('class-lessons')
          return { toast: r?.toast || t.bookImported }
        },
      },
    }
    api.panel('class-lessons', lessonsPanelDef)

    api.panel('class-review', {
      view: (scope, caps) => {
        const t = T(caps)
        return {
          v: 2,
          type: 'stack',
          title: t.wrong,
          accent: 'amber',
          children: [
            { type: 'callout', text: { $: 'data.dueText' }, tone: { $: 'data.dueTone' } },
            { type: 'list', items: { $: 'data.dueList' } },
            { type: 'list', items: { $: 'data.wrongList' } },
            { type: 'text', text: { $: 'data.emptyHint' }, tone: 'muted' },
            { type: 'actions', items: [
              { label: t.practice, action: 'promptReview',  icon: 'refresh' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const tick = async () => {
          const st = await load()
          const now = Date.now()
          const due = dueItems(st, now)
          const t = T(caps)
          emitSafe(emit, {
            dueText: due.length ? `${t.today} ${due.length} ${t.due}` : t.emptyReview,
            dueTone: due.length ? 'warn' : 'good',
            emptyHint: st.wrongs.length ? '' : t.emptyWrong,
            dueList: due.slice(0, 20).map((x) => ({
              title: x.title,
              subtitle: x.subtitle,
              trailing: t.practice,
              action: { id: 'openItem', args: { kind: x.kind, id: x.id } },
            })),
            wrongList: st.wrongs.slice(0, 30).map((w) => ({
              title: cut(w.question, 44),
              subtitle: `${cut(w.topic, 24)} · ${w.interval || 1} ${t.days}`,
              trailing: t.del,
              action: { id: 'removeWrong', args: { id: w.id } },
            })),
          })
        }
        return registerPanelTick('class-review', tick)
      },
      actions: {
        promptReview: async (scope, event) => {
          const st = await load()
          const rule = st.settings.interactiveQuiz !== false ? '\n\n' + quizRuleText(true, false) : ''
          return { insert: `${T(event).reviewPrompt}${rule}`.slice(0, 2000) }
        },
        openItem: async (scope, event) => {
          const { kind, id } = event?.value || {}
          const st = await load()
          const t = T(event)
          if (kind === 'wrong') {
            const w = st.wrongs.find((x) => x.id === id)
            if (w) {
              const rule = st.settings.interactiveQuiz !== false ? '\n请针对这道错题考察的知识点，用原生 quiz 卡片出 2 道变式题让我重做巩固（不要照抄原题），末尾放 options 卡问我是否掌握。' : ''
              return { insert: `${t.cardWrong}：${cut(w.question, 200)}\n${t.fix}：${rule}`.slice(0, 2000) }
            }
          } else if (kind === 'book') {
            const b = st.books.find((x) => x.id === id)
            if (b) return { insert: `${t.continueRead}：${bookBrief(b)}\n` }
          } else {
            const c = st.cards.find((x) => x.id === id)
            if (c) return { insert: `${t.cardReview}：${cut(c.front, 200)}\n` }
          }
          return { toast: t.nothingExport }
        },
        removeWrong: async (scope, event) => {
          const id = event?.value?.id
          await mutate((st) => { st.wrongs = st.wrongs.filter((x) => x.id !== id) })
          notifyPanel('class-review')
          notifyPanel('class-home')
          return { toast: T(event).removed }
        },
      },
    })

    // 试卷库面板（class-books）：按指定教材或指定课程出卷、复制已存试卷、补录/追加试卷正文。
    const paperTargetByNav = new Map()
    onDispose(() => paperTargetByNav.clear())
    const papersPanelDef = {
      view: (scope, caps) => {
        const t = T(caps)
        return {
          v: 2,
          type: 'stack',
          title: t.paperLibTab,
          accent: 'teal',
          children: [
            { type: 'text', text: t.paperLibHint, tone: 'muted' },
            { type: 'actions', items: [
              { label: t.newPaperByBook, action: 'makePaper', icon: 'question' },
            ] },
            { type: 'collapsible', label: t.paperSelectCourse, expanded: false, children: [
              { type: 'list', items: { $: 'data.coursePaperList' } },
            ] },
            { type: 'collapsible', label: t.paperSelectBook, expanded: false, children: [
              { type: 'list', items: { $: 'data.bookPaperList' } },
            ] },
            { type: 'list', items: { $: 'data.paperList' } },
            { type: 'text', text: { $: 'data.paperEmptyHint' }, tone: 'muted' },
            { type: 'text', text: t.paperGradeHint, tone: 'muted' },
            { type: 'actions', items: [
              { label: t.paperExport, action: 'exportPaper', icon: 'copy' },
            ] },
            { type: 'collapsible', label: t.paperSaved, expanded: false, children: [
              { type: 'text', text: t.paperManualHint, tone: 'muted' },
              { type: 'form', label: t.paperExport, submit: 'importPaperText', submitLabel: t.paperSaved, children: [
                { type: 'textField', label: t.paperTitle, bind: 'data.draftPaperTitle', maxLength: 40, placeholder: t.paperTitle },
                { type: 'textField', label: t.paperPasteLabel, bind: 'data.draftPaperBody', multiline: true, maxLength: 1250, placeholder: '粘贴试卷或批改正文（≤1250字/次，可多次追加）' },
              ] },
              { type: 'list', items: { $: 'data.paperAppendList' } },
            ] },
            { type: 'collapsible', label: t.chooseAfter, expanded: false, children: [
              { type: 'actions', items: [
                { label: t.makeMindmap, action: 'afterMindmap', icon: 'diagram' },
                { label: t.makeStory, action: 'afterStory', icon: 'book' },
              ] },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const tick = async () => {
          const st = await load()
          const t = T(caps)
          const papers = st.papers.slice(0, 30)
          emitSafe(emit, {
            paperEmptyHint: papers.length ? '' : t.paperNone,
            paperList: papers.map((p) => ({
              title: cut(p.scope || p.bookTitle || t.paperTitle, 40),
              subtitle: `${p.status === 'graded' ? t.paperDone : t.paperPending} · ${new Date(p.at || Date.now()).toLocaleDateString()}`,
              trailing: t.viewPaper,
              action: { id: 'copyPaper', args: { id: p.id } },
            })),
            coursePaperList: st.courses.slice(0, 20).map((c) => ({
              title: cut(c.title, 32),
              subtitle: `${t.lessonCountLabel}${st.lessons.filter((l) => l.courseId === c.id).length} ${t.courseLessonsUnit}`,
              trailing: t.paperTitle,
              action: { id: 'makePaperForCourse', args: { id: c.id } },
            })),
            bookPaperList: st.books.slice(0, 8).map((b) => ({
              title: cut(b.title, 32),
              subtitle: `${b.done}/${b.chapterCount} · ${b.chapter ? cut(b.chapter, 20) : ''}`,
              trailing: t.paperTitle,
              action: { id: 'makePaperForBook', args: { id: b.id } },
            })),
            paperAppendList: papers.slice(0, 6).map((p) => ({
              title: cut(p.scope || p.bookTitle || t.paperTitle, 28),
              subtitle: p.id === paperTargetByNav.get(navKeyOf(scope)) ? t.targetPaperSelected : t.selectTargetPaper,
              trailing: p.id === paperTargetByNav.get(navKeyOf(scope)) ? '✓' : '+',
              action: { id: 'selectPaperTarget', args: { id: p.id } },
            })),
            draftPaperTitle: '',
            draftPaperBody: '',
          })
        }
        return registerPanelTick('class-books', tick)
      },
      actions: {
        makePaper: (scope, event) => makePaper(null, event),
        makePaperForCourse: (scope, event) => makePaper(null, event, event?.value?.id),
        makePaperForBook: (scope, event) => makePaper(event?.value?.id, event),
        makePaperByCourse: async (scope, event) => {
          // 兼容旧按钮：若指定了 courseId 或 id 用指定的，否则用当前在读教材关联课程，再退到第一门课
          const explicit = event?.value?.courseId || event?.value?.id
          if (explicit) return makePaper(null, event, explicit)
          const st = await load()
          const activeB = st.books.find((b) => b.status === 'active')
          const linkedCourse = activeB && st.courses.find((c) => c.bookId === activeB.id)
          const course = linkedCourse || st.courses[0]
          return course ? makePaper(null, event, course.id) : { toast: T(event).noCourse }
        },
        copyPaper: async (scope, event) => {
          const id = event?.value?.id
          const st = await load()
          const p = st.papers.find((x) => x.id === id)
          const body = await readPaperBody(p)
          const t = T(event)
          if (!body) return { toast: t.paperNotSaved }
          return { copy: cut(body, 8000), toast: t.copiedPaper }
        },
        exportPaper: async (scope, event) => {
          const st = await load()
          const t = T(event)
          // 优先导出最新一份有正文的试卷，而不是依赖已被 normalize 丢弃的 p.text 字段
          let chosen = null
          for (const p of st.papers) {
            const b = await readPaperBody(p)
            if (b) { chosen = { p, b }; break }
          }
          if (!chosen) return { toast: t.nothingExport }
          return { copy: cut(chosen.b, 8000), toast: t.exported }
        },
        importPaperText: async (scope, event) => importPaperBodyImpl(scope, event, paperTargetByNav.get(navKeyOf(scope)) || ''),
        selectPaperTarget: (scope, event) => {
          const id = typeof event?.value?.id === 'string' ? event.value.id : ''
          if (id) paperTargetByNav.set(navKeyOf(scope), id)
          notifyPanel('class-books')
          return null
        },
        importPaperTextTo: async (scope, event) => importPaperBodyImpl(scope, event, event?.value?.id || ''),
        afterMindmap: (scope, event) => ({ insert: T(event).mindmapPrompt }),
        afterStory: (scope, event) => ({ insert: T(event).storyPrompt }),
      },
    }
    api.panel('class-books', papersPanelDef)

    async function importPaperBodyImpl(scope, event, targetId) {
      const t = T(event)
      const body = String(event?.value?.draftPaperBody || '').trim()
      if (!body) return { toast: t.noContent }
      // 独立试卷表单 textField maxLength=1250，UTF-8 最大约 3.75KB + JSON 开销 < 4 KiB 上限
      if (Buffer.byteLength(body, 'utf8') > 3850) return { toast: t.pasteTooLong }
      const title = cut(event?.value?.draftPaperTitle, 60)
      const st = await load()
      let pid = targetId && st.papers.some((p) => p.id === targetId) ? targetId : ''
      const prevText = pid ? await readPaperBody(st.papers.find((p) => p.id === pid)) : ''
      const combined = prevText ? `${prevText}\n\n---\n${body}` : body
      if (!pid) pid = uid()
      const okBody = await savePaperBody(pid, combined, st.papers)
      if (!okBody) return failSaveToast(event)
      const { ok } = await mutate((s) => {
        const existing = s.papers.find((p) => p.id === pid)
        if (existing) {
          existing.preview = cut(combined.replace(/\s+/g, ' '), 120)
          if (title) existing.scope = title
          if (/批改|评分|答案与解析/.test(body)) existing.status = 'graded'
          existing.at = Date.now()
          s.papers = [existing, ...s.papers.filter((p) => p.id !== pid)].slice(0, 30)
        } else {
          s.papers.unshift({
            id: pid, bookId: '', bookTitle: '', scope: cut(title || combined.replace(/\s+/g, ' '), 50),
            preview: cut(combined.replace(/\s+/g, ' '), 120), at: Date.now(), status: /批改|评分|答案与解析/.test(body) ? 'graded' : 'pending',
          })
          s.papers = s.papers.slice(0, 30)
        }
      })
      notifyPanel('class-books')
      if (!ok) return failSaveToast(event)
      return { toast: t.paperSaved, refresh: true }
    }

    // 文件选择回调：回调结束后句柄即失效，必须在本次回调内完成 readPickedFile 把字节读进内存。
    // 文件选择回调有桥接 3 秒硬超时，且禁止返回 open/insert/pending，只允许 toast/patch/refresh。
    // 策略：回调内读完所有选中文件的字节（同步内存拷贝，毫秒级），立即返回 toast；解析放到 setTimeout 后台跑。
    // 每个后台任务独立 taskId 跟踪状态（列表保存在内存，随插件卸载清理），不用单一序号丢弃先发的任务。
    let importStatus = null
    const importTasks = new Map()
    let taskSeq = 0
    const bgTimers = new Set()

    const summarizeImports = () => {
      const now = Date.now()
      for (const [k, t] of importTasks) {
        if (t.done && now - t.at > IMPORT_STALE_MS) importTasks.delete(k)
      }
      const running = [...importTasks.values()].filter((t) => !t.done)
      const recentDone = [...importTasks.values()].filter((t) => t.done).sort((a, b) => b.at - a.at).slice(0, 2)
      if (running.length && recentDone.length) {
        importStatus = { tone: 'info', text: `已完成 ${recentDone.length} 本，另有 ${running.length} 本解析中…` }
      } else if (running.length) {
        const names = running.slice(0, 2).map((t) => cut(t.name, 10)).join('、')
        importStatus = { tone: 'info', text: `正在解析 ${running.length} 本：${names}…` }
      } else if (recentDone.length) {
        const bad = recentDone.find((t) => !t.ok)
        const good = recentDone.find((t) => t.ok)
        importStatus = bad
          ? { tone: 'warn', text: `${cut(bad.name, 10)}：${bad.msg}` }
          : { tone: 'good', text: good ? `${cut(good.name, 12)} ${good.msg}` : '' }
      } else importStatus = null
    }

    const scheduleBg = (fn, delayMs) => {
      const timer = setTimeout(() => {
        bgTimers.delete(timer)
        if (disposed) return
        Promise.resolve(fn()).catch(() => {})
      }, delayMs)
      bgTimers.add(timer)
      timer.unref?.()
      return timer
    }

    const handlePick = async (scope, event) => {
      const t = T(event)
      const files = Array.isArray(event?.value?.files) ? event.value.files.slice(0, 4) : []
      if (event?.value?.status !== 'selected' || !files.length) {
        return { toast: zh(event) ? '已取消选择' : 'Cancelled' }
      }
      // 1) 回调内只读字节到内存 Buffer（readPickedFile 走 AsyncLocalStorage 同步拷贝）
      const accepted = []
      let rejectedTooLarge = 0
      let failedRead = 0
      for (const f of files) {
        if (typeof f?.bytes === 'number' && f.bytes > 8 * 1024 * 1024) { rejectedTooLarge++; continue }
        try {
          const buf = await api.readPickedFile(f.handle)
          accepted.push({ buf, name: String(f.name || '教材').slice(0, 120), mediaType: String(f.mediaType || '') })
        } catch { failedRead++ }
      }
      if (!accepted.length) {
        return { toast: (rejectedTooLarge ? t.bookTooLarge : t.bookReadFail).slice(0, 40) }
      }
      // 2) 为每个文件创建独立后台任务（串行执行解析与落盘可进一步降低手机峰值内存，用任务队列逐个消费）
      const taskIds = []
      for (const item of accepted) {
        const taskId = `${Date.now().toString(36)}-${++taskSeq}`
        taskIds.push(taskId)
        importTasks.set(taskId, { id: taskId, name: item.name, done: false, ok: false, msg: '', at: Date.now() })
      }
      summarizeImports()
      notifyPanel('class-lessons')

      // 串行后台队列消费这一批任务（不阻塞当前 3 秒回调），同一时刻只解析一个大文件，保护手机内存
      scheduleBg(async () => {
        for (let idx = 0; idx < accepted.length; idx++) {
          if (disposed) break
          const item = accepted[idx]
          const tid = taskIds[idx]
          const rec = importTasks.get(tid)
          if (!rec) continue
          try {
            const text = await extractBook(item.name, item.buf, item.mediaType)
            if (disposed) break
            if (!text || !text.trim()) {
              rec.done = true; rec.ok = false; rec.msg = t.bookEmpty; rec.at = Date.now()
            } else {
              const title = item.name.replace(/\.[^.]+$/, '')
              const r = await addBook(title, text, event)
              rec.done = true; rec.ok = !r || !r.toast || (r.toast.includes(t.bookImported) || r.toast.includes(t.bookTitle) || r.toast.startsWith(t.bookImported))
              rec.ok = Boolean(r?.open)
              rec.msg = String(r?.toast || t.bookImported)
              if (!rec.ok) rec.msg = String(r?.toast || t.bookReadFail)
              rec.at = Date.now()
            }
          } catch {
            if (disposed) break
            rec.done = true; rec.ok = false; rec.msg = t.bookReadFail; rec.at = Date.now()
          }
          summarizeImports()
          notifyPanel('class-lessons')
          notifyPanel('class-home')
        }
      }, 30)

      const summaryToast = rejectedTooLarge
        ? `已读 ${accepted.length} 个开始解析，${rejectedTooLarge} 个超 8MB 跳过`
        : (accepted.length > 1 ? `已开始后台解析 ${accepted.length} 本教材` : '已开始解析教材，完成后自动加入课程')
      return { toast: String(summaryToast).slice(0, 40) }
    }

    // 胶囊 / 长按菜单 / 斜杠命令点按。wants 声明的 clipboard/draft/message 挂在 scope 上。
    api.on('class-wrong', async (scope, event) => {
      const msg = cut(scope?.message, 2000)
      const t = T(event)
      if (!msg) return { toast: t.noContent }
      const parsed = parseReply(msg)
      await mutate((st) => {
        st.wrongs.unshift({
          id: uid(),
          topic: cut(parsed.title, 80),
          question: cut(parsed.question || msg, 300),
          answer: parsed.answer,
          fix: '',
          lastAt: Date.now(),
          nextAt: Date.now(),
          interval: 1,
          streak: 0,
          wrongCount: 1,
          status: 'review',
        })
      })
      await pushNote(scope, { kind: 'wrong', text: cut(msg, 300) })
      notifyPanel('class-review')
      notifyPanel('class-home')
      return { toast: t.added }
    })

    api.on('class-note', async (scope, event) => {
      const msg = cut(scope?.message, 2000)
      const t = T(event)
      if (!msg) return { toast: t.noContent }
      const parsed = parseReply(msg)
      await mutate((st) => {
        st.cards.unshift({
          id: uid(), kind: 'note', topic: cut(parsed.title, 80),
          front: cut(msg, 600), back: '', createdAt: Date.now(),
        })
        if (parsed.title && !st.profile.weak.includes(parsed.title)) {
          st.profile.weak.unshift(cut(parsed.title, 80))
          st.profile.weak = st.profile.weak.slice(0, 30)
        }
      })
      await pushNote(scope, { kind: 'note', text: cut(msg, 300) })
      notifyPanel('class-home')
      return { toast: t.saved }
    })

    api.on('cmd-start', (scope, event) => ({ insert: T(event).askPrompt }))
    api.on('cmd-quiz', (scope, event) => buildQuizPrompt(scope, event))
    api.on('cmd-explain', (scope, event) => ({ insert: T(event).explainPrompt }))
    api.on('cmd-paper', (scope, event) => makePaper(null, event))
    api.on('import-textbook', (scope, event) => handlePick(scope, event))
    api.on('session-profile', (scope, event) => quickProfile(scope, event))
    // 原生胶囊「记忆导图」：只把导图提示词放进输入框，绝不自动发送。

    api.on('session-export', async (scope, event) => {
      const st = await load()
      const notes = await loadNotes(scope)
      const t = T(event)
      const text = [
        `# ${t.aiClass}`,
        ...st.courses.map((c) => `- ${t.course}: ${c.title}`),
        ...st.lessons.map((l) => `- ${t.lesson}: ${l.done ? '✓' : '·'} ${l.title}`),
        ...st.books.map((b) => `- ${t.bookPick}: ${b.title} ${b.done}/${b.chapterCount}`),
        ...st.wrongs.map((w) => `- ${t.wrong}: ${w.question}`),
        ...notes.map((n) => `- ${t.note}: ${n.text}`),
      ].join('\n').slice(0, 8000)
      return text.length > 30 ? { copy: text, toast: t.exported } : { toast: t.nothingExport }
    })

    /**
     * 回合完成钩子：
     * 1. 若开启思维导图/记忆故事且判定教学完成，填入对应提示词后直接返回；
     * 2. 识别教材章节推进（点名后续章节标题，或引用当前章节片段）；
     * 3. 自动存档试卷与批改结果、dsh-ui 讲解卡、小测闪卡与学习计划；
     * 4. 写入本会话笔记，供「导出课堂记录」使用。
     */
    api.onEvent('turn.completed', async (payload) => {
      const st = await load()
      const p = typeof payload === 'string' ? {} : (payload || {})
      const sid = p?.scope?.sessionId || ''
      const turn = pending.get(sid)?.text || ''
      if (sid) pending.delete(sid)
      const text = typeof payload === 'string'
        ? payload
        : ([p.text, p.content, p.response, p.output, p.reply,
            p.assistantText, p.assistant?.text, p.message?.content, p.turn?.text,
            ...(Array.isArray(p.messages) ? p.messages.map((m) => (typeof m === 'string' ? m : m?.content)) : [])]
            .find((v) => typeof v === 'string' && /```dsh-ui|教材|试卷|章节|答案|批改/i.test(v)) ?? '')
      const anyContent = (typeof text === 'string' && text.trim()) || turn
      if (!anyContent) return
      const locale = p?.scope?.locale ?? p?.locale
      const wantsMindmap = st.outcome.mindmap === 'on'
      const wantsStory = st.outcome.story === 'on'
      const state = sid ? teaching.get(sid) : null
      const isFinal = (wantsMindmap || wantsStory)
        && state && state.turns >= 2 && !state.asked
        && !/\?|？|小测|测验|试卷|出题|批改|练习|quiz|exam/i.test(turn)
        && /(讲完|学完|懂了|明白了|总结一下|小结|完成|继续下一|都懂|记住|归纳)/i.test(turn)
      if (sid) teaching.delete(sid)
      // 注意：桥接的 onEvent('turn.completed') 是纯通知，返回值 insert 不会被执行。
      // 因此学完收尾时通过状态条短暂显示一次「可生成记忆导图/故事」提醒（5 秒后恢复常态），由用户点状态条去面板或胶囊生成。
      if (isFinal && stripEnabledCached()) {
        const t = T(locale)
        for (const pushTip of stripTips) {
          try { pushTip(t.outcomeReadyTip) } catch {}
        }
        const tt = setTimeout(() => { tipTimers.delete(tt); if (!disposed) for (const pushStrip of [...stripPushers]) pushStrip() }, 6000)
        tt.unref?.()
        tipTimers.add(tt)
      }
      if (!st.settings.autoTrack) return
      if (!text || typeof text !== 'string') return
      const parsed = parseReply(text)
      const topic = parsed.title || cut(text.replace(/```[\s\S]*?```/g, '').trim(), 60) || '课堂'
      const hasQuiz = /quiz|小测|测验|练习|题目/i.test(parsed.title + parsed.question)
      const isPaper = /试卷|模拟卷|exam paper|mock paper/i.test(parsed.title + text.slice(0, 400))
      const isGrading = /批改|评分|参考答案|答案与解析|answer key|grading/i.test(text.slice(0, 600))
      const book = st.books.find((b) => b.status === 'active') || st.books[0]
      let progressChanged = false
      if (book && !isPaper && !isGrading && text.length >= 40) {
        // 用户提问或老师回复点名了教材章节，或引用了教材片段，自动推进到该章节
        const active = book.chapters[Math.min(book.chapterIndex, book.chapterCount - 1)]
        const activeBody = (await readChapter(book, Math.min(book.chapterIndex, book.chapterCount - 1))).slice(0, 80)
        const hits = (activeBody && activeBody.length > 12 && text.includes(activeBody.slice(0, 24)))
        const named = book.chapters.findIndex((c, i) => i > book.chapterIndex && c.title.length >= 3 && text.includes(c.title))
        if (named >= 0) {
          await mutate((s) => {
            const b = s.books.find((x) => x.id === book.id)
            if (!b) return
            b.chapterIndex = named
            b.done = Math.max(b.done, named)
            b.chapter = b.chapters[named]?.title || b.chapter
            b.lastAt = Date.now()
            b.nextAt = Date.now() + DAY
            const courseIds = new Set(s.courses.filter((c) => c.bookId === b.id).map((c) => c.id))
            for (const l of s.lessons) {
              if (courseIds.has(l.courseId) && l.bookChapterIndex >= 0 && l.bookChapterIndex < named) l.done = true
            }
            s.profile.updatedAt = Date.now()
          })
          progressChanged = true
        } else if (hits && book.chapterIndex < book.chapterCount - 1) {
          await advanceBook(book.id, { locale: p?.scope?.locale ?? p?.locale })
          progressChanged = true
        }
      }
      // 试卷正文读写使用外层公共助手 savePaperBody / readPaperBody
      let dirtyPaperId = ''
      await mutate((s) => {
        const block = (s.blocks ??= {})
        if (isPaper) {
          const pid = uid()
          dirtyPaperId = pid
          s.papers.unshift({
            id: pid, bookId: book?.id || '', bookTitle: book?.title || '',
            scope: cut(parsed.title, 80), preview: cut(text.replace(/\s+/g, ' '), 120), at: Date.now(), status: 'pending',
          })
          s.papers = s.papers.slice(0, 30)
        } else if (isGrading) {
          const latest = s.papers.find((x) => x.status === 'pending') || s.papers[0]
          if (latest) {
            dirtyPaperId = latest.id
            latest.status = 'graded'
          }
        }
        if (!parsed.cards.length && !parsed.question && !isPaper && !isGrading && !progressChanged) return
        for (const view of parsed.cards.slice(0, 2)) {
          s.cards.unshift({
            id: uid(), kind: hasQuiz ? 'quiz' : 'board',
            topic, title: cut(view.title || topic, 80), view,
            createdAt: Date.now(),
          })
          const key = `${cut(view.title || topic, 60)}|${JSON.stringify(view).length}`
          block[key] = { view, title: cut(view.title || topic, 80), updatedAt: Date.now() }
        }
        if (parsed.question) {
          s.cards.unshift({
            id: uid(), kind: 'flashcard', topic,
            front: cut(parsed.question, 300), back: cut(parsed.answer, 300),
            interval: 1, streak: 0, nextAt: Date.now(), createdAt: Date.now(),
          })
          if (hasQuiz) {
            s.schedule.unshift({ id: uid(), topic, kind: 'quiz', at: Date.now(), done: false })
          }
        }
        s.cards = s.cards.slice(0, 200)
        s.schedule = s.schedule.slice(0, 200)
        const keys = Object.keys(block)
        for (const k of keys.slice(55)) delete block[k]
      })
      if (dirtyPaperId) {
        try {
          const prevBody = await storage.get(`paper/${dirtyPaperId}`).catch(() => '')
          const combined = (isGrading && prevBody ? prevBody + '\n\n---\n' : '') + text
          const cur = await load()
          await savePaperBody(dirtyPaperId, combined, cur.papers)
        } catch { /* 忽略 */ }
        notifyPanel('class-books')
      }
      await pushNote(p?.scope || {}, { kind: 'turn', text: cut(parsed.title || topic, 120) })
    })

    onDispose(() => {
      if (manifestTimer) { clearTimeout(manifestTimer); manifestTimer = null }
      for (const t of bgTimers) clearTimeout(t)
      bgTimers.clear()
      for (const t of tipTimers) clearTimeout(t)
      tipTimers.clear()
      stripPushers.clear()
      stripTips.clear()
      panelTickers.clear()
      courseNavMap.clear()
      pending.clear()
      teaching.clear()
    })
  })
}
