/**
 * AI 课堂 · dsh-go 原生学习插件（无黑板，纯原生卡片与面板）。
 *
 * 架构速览（给后续维护者）：
 * - package.json 的 "dshGo" 清单声明胶囊、菜单、状态条、4 个面板、4 个命令、
 *   2 个设置项、文件导入动作；App 只画声明和 JSON 视图，不执行本文件。
 * - cordis.patch.yml 注册会话预设「AI 课堂 · 私人教师」，规定教学风格与 dsh-ui 卡片格式。
 * - lib/book-parse.mjs 负责把 PDF/Word/PPT/EPUB/HTML/MD 等教材转成纯文本并切分章节。
 * - 本文件是 Host 半侧：所有逻辑写在 ctx.inject(['dshGo'], ...) 内，处理点按、推数据、
 *   订阅生命周期事件与发送前拦截。
 *
 * 存储约束（务必遵守）：
 * - ctx.dshGo.storage 单插件总配额 1 MiB，单值上限 64 KiB，单作用域最多 256 个键。
 * - 因此主状态放 GLOBAL_KEY，会话笔记放 SESSION_KEY，教材正文按 48 KB 分片存独立键，
 *   删除教材时必须同步清理对应分片，否则会撞配额。
 * - 所有效果里的 insert 只填入输入框，绝不自动发送。
 */
import { readFileSync as fsRead, writeFileSync as fsWrite } from 'node:fs'
import { fileURLToPath } from 'node:url'

export const name = 'local-ai-class'

// 教材解析与章节切分是纯函数模块，与插件宿主解耦，方便单独测试。
const { extractBook, splitChapters } = await import('./book-parse.mjs')

// 复习间隔为 1 天；以下常量共同控制内存与存储占用上限。
const DAY = 86_400_000
const GLOBAL_KEY = 'state/v1'
const SESSION_KEY = 'notes/v1'
const MAX_STRIP = 24
const BOOK_TEXT = 240_000
const CHUNK_BYTES = 48_000
const MAX_CHAPTERS = 120
const MAX_BOOKS = 8
const COURSE_TITLE_MAX = 30

// 中英文案表：所有面向用户的短文案集中在此，视图与效果只通过 T(event).key 取用。
const W = {
  zh: {
    noTitle: '先填一个课程标题',
    noTopic: '先写要讲或要考的内容',
    noContent: '没有可保存的内容',
    saved: '已保存',
    added: '已加入',
    removed: '已移除',
    cleared: '已清空',
    exported: '课堂记录已复制',
    nothingExport: '还没有课堂记录',
    noBook: '还没有导入教材',
    noBookFile: '请先选一份教材文件',
    bookTooLarge: '教材太大，请选 8 MB 以内的纯文本、Markdown 或 HTML',
    bookReadFail: '读不到文件内容，请重新选择',
    bookImported: '教材已导入',
    bookEmpty: '没读出文字，可能是扫描版 PDF 或加密文档',
    bookAttach: '把当前教材上传到对话，老师就能照着讲',
    bookPick: '导入教材',
    bookPickHint: '支持 PDF / Word / PPT / EPUB / MD / HTML / TXT，最多 8 MB',
    bookNeedFiles: '当前 App 不支持文件选择，可在「文件」页上传教材后把正文贴进对话，我再帮你存档',
    bookTitle: '教材标题',
    bookPaste: '粘贴教材正文',
    paperTitle: '一键生成试卷',
    paperPrompt: '请按这份教材当前进度对应的章节，出一份完整试卷（选择题、填空题、简答题），先只给试卷不给答案，等我答完再逐题批改：',
    paperExport: '导出试卷',
    paperSource: '教材出题范围',
    paperGraded: '试卷批改',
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
    mindmapSub: '开启后学完整段内容时自动整理导图',
    storySub: '开启后学完整段内容时自动编写故事',
    capsuleGroup: '胶囊开关',
    capsuleHint: '最多同时开启 2 个胶囊；切换后约 3 秒生效，切回聊天页即可看到。',
    capsuleFullToast: '最多同时开启 2 个胶囊，请先关闭一个',
    capProfileLabel: '学习画像',
    capQuizLabel: '随堂测',
    capMindmapLabel: '记忆导图',
    capStoryLabel: '记忆故事',
    stripNoticeLabel: '状态条通知横幅',
    paperLibTab: '试卷库',
    excerptLabel: '教材原文预览',
    noLinkedChapter: '本课时未关联教材章节（自建课时或手动添加）',
    notStudied: '未学',
    markDoneToggle: '标记已学',
    stylePromptLabel: '没听懂？换一种讲法（填入输入框）',
    delCourse: '删除课程',
    noCourse: '先新建或选择一门课程',
    noMissing: '教材目录已全部排进课程',
    paperNone: '还没有试卷，点上方按钮一键生成',
    paperGradeHint: '作答后直接回复老师批改；模型批改回复会自动追加到对应试卷记录。',
    paperNotSaved: '这份试卷还没有正文记录（请先在对话里生成）',
    teachPrompt: '请按「直觉 → 精确 → 例题 → 小测」详细讲解这一课：',
    restylePrompt: '请把刚才讲的这一课换个方式重讲：',
    goPapers: '出试卷',
    courseListTitle: '我的课程',
    newCourse: '新建课程',
    newCoursePh: '课程名称，例如：线性代数',
    importBook: '导入教材建课',
    pasteBuildCourse: '粘贴正文建课',
    pasteBuildSubmit: '粘贴建课',
    importBookHint: '导入一本教材会自动拆出章节排课；也可以手动新建课程。',
    bookCount: '本教材',
    openCourse: '进入 ›',
    backCourses: '← 课程列表',
    backCourse: '← 返回课程',
    lessonOutline: '课时大纲',
    mappedLesson: '已排进课时',
    unmappedChapters: '教材未排课章节',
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
    pages: '节',
    paperLibHint: '在这里按教材进度或课程范围一键出卷，查看已存试卷与批改记录。导入教材、排课和教材进度已移到「课程」里。',
    paperPending: '待作答',
    paperDone: '已批改',
    viewPaper: '复制',
    gradePaper: '去批改',
    newPaperByCourse: '按课程出卷',
    newPaperByBook: '按教材出卷',
    copiedPaper: '试卷已复制，粘贴到对话即可作答',
    assessPrompt: '在正式排这门课之前，请先出 3 道由浅入深的选择题测一测我的基础（用 dsh-ui options 卡出题，先不给答案），再根据我的回答定课程难度：',
    cheatPrompt: '请把下面这门课的核心概念、公式、定理和最容易错的点整理成一张「一页纸速查表」，用 dsh-ui 卡片输出（keyValue 或 table 排版，控制在 4 KB 内）：',
    courseMindmapPrompt: '请把下面这门课整理成一张完整的知识思维导图（根 title 写课程名，children 按单元/模块分 stack 分支，每支列关键概念）：',
    chooseAfter: '学完想再要一份？',
    makeMindmap: '生成思维导图',
    makeStory: '生成记忆故事',
    page: '页',
    scanned: '扫描版',
    read: '读到这里',
    startRead: '开始学习',
    continueRead: '继续学习',
    markRead: '标记已学',
    chapter: '章节',
    bookProgress: '已读进度',
    emptyCourse: '还没有课程',
    emptyLesson: '还没有课时',
    emptyWrong: '错题本是空的',
    emptyNote: '还没有课堂笔记',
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
    practiceTopic: '请针对这一课时出一组练习（先出题不给答案，等我答完再逐题批改）：',
    quizPrompt: '出一份随堂小测，先别给答案，等我答完再批改：',
    reviewPrompt: '按我的错题和复习计划，安排今天该练什么：',
    cardStart: 'AI 课堂 · 课程蓝图',
    cardExplain: 'AI 课堂 · 分步讲解',
    cardQuiz: 'AI 课堂 · 随堂小测',
    cardReview: 'AI 课堂 · 今日复习',
    cardWrong: 'AI 课堂 · 错题订正',
    cardNote: 'AI 课堂 · 课堂笔记',
    cardSummary: 'AI 课堂 · 学习画像',
    profileCopied: '画像已复制，可直接粘贴发给老师',
    profileSummary: '学习画像',
    profileHeader: '请根据以下我的学习画像因材施教（基础、目标、薄弱点与偏好）：',
    topic: '主题',
    goal: '目标',
    level: '基础',
    weekly: '每周时长',
    steps: '教学步骤',
    check: '随堂检验',
    hint: '先想想再点开',
    questions: '题目',
    scope: '范围',
    count: '题量',
    difficulty: '难度',
    key: '答案要点',
    why: '错因',
    fix: '正确思路',
    source: '来源',
    next: '下一步',
    since: '上次更新',
    days: '天',
    confirmTitle: '确认删除',
    confirmText: '删除后不可恢复，确定吗？',
    del: '删除',
    cancel: '取消',
    noAnswer: '未答过',
    correct: '答对',
    practice: '再练一次',
    addLesson: '加一讲',
    confirmAdd: '添加',
    confirmCreate: '创建',
    addCourse: '建课程',
    coursePlaceholder: '课程标题',
    lessonPlaceholder: '课时标题',
  },
  en: {
    noTitle: 'Enter a course title first',
    noTopic: 'Enter a topic first',
    noContent: 'Nothing to save',
    saved: 'Saved',
    added: 'Added',
    removed: 'Removed',
    cleared: 'Cleared',
    exported: 'Class notes copied',
    nothingExport: 'No class notes yet',
    noBook: 'No textbooks yet',
    noBookFile: 'Select a textbook file first',
    bookTooLarge: 'File too large; use text, Markdown or HTML under 8 MB',
    bookReadFail: 'Could not read the file; please select again',
    bookImported: 'Textbook imported',
    bookEmpty: 'No readable text; the PDF may be scanned or encrypted',
    bookAttach: 'Attach this textbook to chat so the tutor can teach from it',
    bookPick: 'Import textbook',
    bookPickHint: 'PDF / Word / PPT / EPUB / MD / HTML / TXT, up to 8 MB',
    bookNeedFiles: 'This app has no file picker; upload the book in Files and paste its text into chat to archive it',
    bookTitle: 'Title',
    bookPaste: 'Paste textbook text',
    paperTitle: 'Generate exam paper',
    paperPrompt: 'Create a full exam paper from the current textbook chapters (multiple choice, fill-in, short answer). Give the paper only, no answer key; grade after I answer:',
    paperExport: 'Export paper',
    paperSource: 'Exam scope',
    paperGraded: 'Exam grading',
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
    paperLibTab: 'Papers',
    excerptLabel: 'Textbook preview',
    noLinkedChapter: 'No textbook chapter linked to this lesson.',
    notStudied: 'To study',
    markDoneToggle: 'Toggle done',
    stylePromptLabel: 'Need another angle?',
    delCourse: 'Delete course',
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
    bookCount: 'book',
    openCourse: 'Open ›',
    backCourses: '← Courses',
    backCourse: '← Back to course',
    lessonOutline: 'Lessons',
    mappedLesson: 'mapped',
    unmappedChapters: 'unscheduled chapters',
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
    pages: 'sections',
    paperLibHint: 'Generate exam papers by book or course and review saved papers here. Textbook import lives in Courses.',
    paperPending: 'To do',
    paperDone: 'Graded',
    viewPaper: 'Copy',
    gradePaper: 'Grade',
    newPaperByCourse: 'Exam by course',
    newPaperByBook: 'Exam by book',
    copiedPaper: 'Paper copied; paste into chat to answer',
    assessPrompt: 'Before planning this course, give me 3 graded multiple-choice placement questions (dsh-ui options cards, no answer key yet) to set the right level: ',
    cheatPrompt: 'Summarize this course into a one-page cheat sheet (core concepts, formulas, common traps) as a dsh-ui card (keyValue or table, under 4 KB): ',
    courseMindmapPrompt: 'Build a complete mind map for this course (root title = course name, stack branches by module with key concepts): ',
    chooseAfter: 'Want a recap?',
    makeMindmap: 'Make mind map',
    makeStory: 'Make memory story',
    page: 'Page',
    scanned: 'Scanned',
    read: 'Read up to here',
    startRead: 'Start reading',
    continueRead: 'Continue reading',
    markRead: 'Mark studied',
    chapter: 'Chapter',
    bookProgress: 'Progress',
    emptyCourse: 'No courses yet',
    emptyLesson: 'No lessons yet',
    emptyWrong: 'No mistakes yet',
    emptyNote: 'No class notes yet',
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
    cardStart: 'AI Class · Course blueprint',
    cardExplain: 'AI Class · Step by step',
    cardQuiz: 'AI Class · Quick quiz',
    cardReview: 'AI Class · Today’s review',
    cardWrong: 'AI Class · Mistake review',
    cardNote: 'AI Class · Class notes',
    cardSummary: 'AI Class · Learner profile',
    profileCopied: 'Profile copied; paste it into chat for the tutor',
    profileSummary: 'Learner profile',
    profileHeader: 'Use my learner profile below to personalize the lesson:',
    topic: 'Topic',
    goal: 'Goal',
    level: 'Level',
    weekly: 'Weekly time',
    steps: 'Steps',
    check: 'Quick check',
    hint: 'Think before revealing',
    questions: 'Questions',
    scope: 'Scope',
    count: 'Count',
    difficulty: 'Difficulty',
    key: 'Answer key',
    why: 'Why it failed',
    fix: 'Correct reasoning',
    source: 'Source',
    next: 'Next',
    since: 'Updated',
    days: 'days',
    confirmTitle: 'Delete',
    confirmText: 'This cannot be undone. Continue?',
    del: 'Delete',
    cancel: 'Cancel',
    noAnswer: 'Not answered',
    correct: 'Correct',
    practice: 'Practice again',
    addLesson: 'Add lesson',
    addCourse: 'Add course',
    coursePlaceholder: 'Course title',
    lessonPlaceholder: 'Lesson title',
  },
}

// 语言判定、截断与 ID 生成。cut 同时承担长度上限保护，避免视图或存储溢出。
const zh = (event) => !String(event?.locale ?? '').startsWith('en')
const T = (event) => W[zh(event) ? 'zh' : 'en']
const cut = (s, n) => String(s ?? '').trim().slice(0, n)
const uid = () => `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`
// 主状态零值。新增字段时务必同时更新 blank()、normalize()（兼容旧数据）与导出逻辑。
const blank = () => ({
  courses: [],
  lessons: [],
  wrongs: [],
  cards: [],
  schedule: [],
  books: [],
  papers: [],
  blocks: {},
  outcome: { mindmap: 'off', story: 'off' },
  profile: { goals: [], strengths: [], weak: [], preferences: '', updatedAt: 0 },
  settings: { dailyMinutes: 20, reviewDays: [1, 2, 4, 7, 15], autoTrack: true, stripNotice: true, capMindmap: true, capQuiz: true, capProfile: false, capStory: false },
})

// 读取旧数据时补齐缺失字段并裁剪越界数组，避免升级后状态结构不一致导致崩溃。
function normalize(raw) {
  const s = blank()
  if (!raw || typeof raw !== 'object') return s
  s.courses = Array.isArray(raw.courses) ? raw.courses.filter((x) => x && typeof x === 'object').slice(0, 40) : []
  s.lessons = Array.isArray(raw.lessons) ? raw.lessons.filter((x) => x && typeof x === 'object').slice(0, 200) : []
  s.wrongs = Array.isArray(raw.wrongs) ? raw.wrongs.filter((x) => x && typeof x === 'object').slice(0, 300) : []
  s.cards = Array.isArray(raw.cards) ? raw.cards.filter((x) => x && typeof x === 'object').slice(0, 200) : []
  s.schedule = Array.isArray(raw.schedule) ? raw.schedule.filter((x) => x && typeof x === 'object').slice(0, 200) : []
  s.courses = s.courses.map((c) => ({ ...c, title: cut(c.title, COURSE_TITLE_MAX), bookId: typeof c.bookId === 'string' ? c.bookId : '' }))
  s.lessons = s.lessons.map((l) => ({ ...l, bookChapterIndex: Number.isInteger(l.bookChapterIndex) ? l.bookChapterIndex : -1 }))
  s.books = Array.isArray(raw.books) ? raw.books.filter((x) => x && typeof x === 'object').slice(0, MAX_BOOKS) : []
  if (raw.outcome && typeof raw.outcome === 'object') {
    s.outcome.mindmap = raw.outcome.mindmap === 'on' ? 'on' : 'off'
    s.outcome.story = raw.outcome.story === 'on' ? 'on' : 'off'
  }
  if (raw.profile && typeof raw.profile === 'object') {
    for (const k of ['goals', 'strengths', 'weak']) {
      if (Array.isArray(raw.profile[k])) s.profile[k] = raw.profile[k].map((v) => cut(v, 120)).slice(0, 30)
    }
    s.profile.preferences = cut(raw.profile.preferences, 2000)
    s.profile.updatedAt = Number(raw.profile.updatedAt) || 0
  }
  if (raw.settings && typeof raw.settings === 'object') {
    s.settings.dailyMinutes = Math.min(240, Math.max(5, Number(raw.settings.dailyMinutes) || 20))
    if (Array.isArray(raw.settings.reviewDays) && raw.settings.reviewDays.length) {
      s.settings.reviewDays = raw.settings.reviewDays.map((n) => Math.min(60, Math.max(1, Number(n) || 1))).slice(0, 8)
    }
    s.settings.autoTrack = raw.settings.autoTrack !== false
    s.settings.stripNotice = raw.settings.stripNotice !== false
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
  const out = { cards: [], title: '', question: '', answer: '' }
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
        if (node.type === 'options' && !out.question) {
          const opts = Array.isArray(node.options) ? node.options : []
          const labels = opts.map((o) => (typeof o === 'string' ? o : o?.label)).filter(Boolean)
          out.question = labels.join(' / ').slice(0, 300)
        }
        if ((node.type === 'callout' || node.type === 'text') && !out.answer && typeof node.text === 'string') {
          if (/答案|正确|key|answer/i.test(node.text)) out.answer = cut(node.text, 300)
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
  ctx.inject(['dshGo'], (ctx) => {
    const api = ctx.dshGo
    const storage = api.storage
    const memory = blank()
    let cached = null

    // 内存缓存 + 私有 KV：读取失败时退回内存副本，容量满时写盘失败也不影响当前会话。
    const load = async () => {
      if (cached) return cached
      try {
        const raw = await storage.get(GLOBAL_KEY)
        cached = normalize(raw)
      } catch { cached = normalize(memory) }
      return cached
    }
    const save = async (state) => {
      cached = state
      Object.assign(memory, state)
      try { await storage.set(GLOBAL_KEY, state) } catch { /* 容量满时至少保留内存副本 */ }
    }
    const mutate = async (fn) => {
      const state = await load()
      const result = await fn(state)
      await save(state)
      return result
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
    // 教材相关助手：activeBook 取当前在读，bookBrief 用于拼提示词，
    // bookKey/readChapter/writeChapters/dropBook 实现分片读写与清理。
    const activeBook = async () => {
      const st = await load()
      return st.books.find((b) => b.status === 'active') || st.books[0] || null
    }
    const bookBrief = (b) => b
      ? `${b.title}（已学 ${b.done}/${b.chapterCount} 节，当前：${b.chapter}）`
      : ''
    const bookKey = (id, i) => `book/${id}/${i}`
    const readChapter = async (b, i) => {
      if (!b || i < 0 || i >= (b.chapters?.length || 0)) return ''
      const c = b.chapters[i]
      const cache = c.text
      if (typeof cache === 'string') return cache
      if (!c.chunks) return ''
      const parts = []
      for (let k = 0; k < c.chunks; k++) {
        try {
          const v = await storage.get(bookKey(b.id, `${i}/${k}`))
          if (typeof v === 'string') parts.push(v)
        } catch { /* 单片丢失则跳过 */ }
      }
      return parts.join('')
    }
    const writeChapters = async (id, chapters) => {
      const meta = []
      for (let i = 0; i < chapters.length; i++) {
        const c = chapters[i]
        const body = cut(c.text, BOOK_TEXT)
        if (body.length <= CHUNK_BYTES) {
          meta.push({ title: c.title, text: body })
        } else {
          const count = Math.ceil(body.length / CHUNK_BYTES)
          for (let k = 0; k < count; k++) {
            await storage.set(bookKey(id, `${i}/${k}`), body.slice(k * CHUNK_BYTES, (k + 1) * CHUNK_BYTES))
          }
          meta.push({ title: c.title, chunks: count })
        }
      }
      return meta
    }
    const dropBook = async (id) => {
      const st = await load()
      const b = st.books.find((x) => x.id === id)
      if (!b) return
      for (let i = 0; i < (b.chapters?.length || 0); i++) {
        const c = b.chapters[i]
        const count = c.chunks || (typeof c.text === 'string' ? 1 : 0)
        for (let k = 0; k < count; k++) {
          try { await storage.delete(bookKey(id, `${i}/${k}`)) } catch { /* 忽略 */ }
        }
      }
      await mutate((s) => {
        s.books = s.books.filter((x) => x.id !== id)
        s.papers = s.papers.filter((p) => p.bookId !== id)
      })
    }
    // 导入一本教材：切章 → 分片落盘 → 写入主状态 → 标记在读并设为次日复习。
    // 按教材章节为课程补齐课时（已有章节不重复添加），返回新增数量。
    const syncBookLessons = (s, book, courseId) => {
      const c = s.courses.find((x) => x.id === courseId)
      if (!c || !book) return 0
      if (!c.bookId) c.bookId = book.id
      const covered = new Set(s.lessons.filter((l) => l.courseId === courseId && l.bookChapterIndex >= 0).map((l) => l.bookChapterIndex))
      let added = 0
      book.chapters.forEach((ch, i) => {
        if (covered.has(i) || s.lessons.length >= 200) return
        s.lessons.push({ id: uid(), courseId, title: cut(ch.title, 80), done: i < (book.done || 0), createdAt: Date.now(), bookChapterIndex: i })
        added++
      })
      return added
    }
    const addBook = async (title, text, event) => {
      const t = T(event)
      const clean = String(text || '').replace(/\r\n?/g, '\n').trim()
      if (!clean) return { toast: t.bookEmpty }
      const raw = splitChapters(clean).slice(0, MAX_CHAPTERS)
      const name = cut(title, 80) || cut(raw[0]?.title, 80) || t.bookTitle
      const courseTitle = cut(title, COURSE_TITLE_MAX) || cut(raw[0]?.title, COURSE_TITLE_MAX) || t.bookTitle
      const id = uid()
      if ((await load()).books.length >= MAX_BOOKS) return { toast: t.bookTooLarge }
      const chapters = await writeChapters(id, raw)
      let courseId = ''
      await mutate((st) => {
        if (st.books.length >= MAX_BOOKS) return
        for (const b of st.books) if (b.status === 'active') b.status = 'paused'
        st.books.unshift({
          id, title: name, status: 'active',
          chapterIndex: 0, chapterCount: chapters.length,
          chapter: chapters[0]?.title || name,
          done: 0, chapters,
          createdAt: Date.now(), lastAt: Date.now(), nextAt: Date.now(),
        })
        const course = { id: uid(), title: courseTitle, bookId: id, createdAt: Date.now() }
        st.courses.unshift(course)
        courseId = course.id
        syncBookLessons(st, st.books[0], courseId)
        st.profile.goals.unshift(courseTitle)
        st.profile.goals = st.profile.goals.slice(0, 30)
      })
      courseNav.mode = 'course'
      courseNav.courseId = courseId
      courseNav.lessonId = null
      return { toast: `${t.bookImported}：${courseTitle}`, open: 'panel:class-lessons' }
    }
    // 为指定课程拼一段用于精讲/出题的上下文（含教材章节原文片段，控制在安全长度内）
    const buildCourseContext = async (st, course) => {
      const lessons = st.lessons.filter((l) => l.courseId === course.id)
      const titles = lessons.map((l) => l.title).join('、')
      let excerpt = ''
      let bookInfo = ''
      const book = st.books.find((b) => b.id === course.bookId)
      if (book) {
        bookInfo = `\n关联教材：${book.title}（已读 ${book.done}/${book.chapterCount} 节，当前：${book.chapter}）`
        const first = lessons.find((l) => l.bookChapterIndex >= 0 && !l.done)
        const idx = first ? first.bookChapterIndex : Math.min(book.chapterIndex, book.chapterCount - 1)
        const body = await readChapter(book, idx)
        if (body) excerpt = `\n教材「${book.chapters[idx]?.title || ''}」原文片段：\n${cut(body, 1400)}`
      }
      return { titles: cut(titles, 500), bookInfo, excerpt, lessonCount: lessons.length }
    }
    // 推进一章进度；读到最后一章时标记 done 并取消复习提醒。
    const advanceBook = async (id, event) => {
      const st = await load()
      const b = st.books.find((x) => x.id === id)
      if (!b) return { toast: T(event).noBook }
      const t = T(event)
      const next = Math.min(b.chapterCount, b.chapterIndex + 1)
      const finished = next >= b.chapterCount && b.chapterIndex >= b.chapterCount - 1
      await mutate((s) => {
        const item = s.books.find((x) => x.id === id)
        if (!item) return
        item.chapterIndex = next
        item.done = next
        item.chapter = item.chapters[Math.min(next, item.chapterCount - 1)]?.title || item.title
        item.lastAt = Date.now()
        item.nextAt = finished ? 0 : Date.now() + DAY
        if (finished) item.status = 'done'
        s.profile.updatedAt = Date.now()
      })
      return {
        toast: finished ? `${t.markRead} · ${b.title}` : `${t.read} ${next}/${b.chapterCount}`,
        refresh: true,
      }
    }
    // 一键出卷：取当前章节及前两章作为范围，附 1200 字教材片段拼成提示词填入输入框。
    // 不自动发送；模型生成后由 turn.completed 自动存档试卷与批改结果。
    // 面板内三级导航状态（内存态，view 同步读取）
    const courseNav = { mode: 'list', courseId: null, lessonId: null }

    const makePaper = async (id, event, courseId) => {
      const st = await load()
      if (courseId) {
        const course = st.courses.find((c) => c.id === courseId)
        if (!course) return { toast: T(event).noCourse }
        const linkedBook = st.books.find((b) => b.id === course.bookId)
        if (linkedBook) return makePaper(linkedBook.id, event)
        const ctxInfo = await buildCourseContext(st, course)
        const prompt = `${T(event).paperPrompt}\n课程：${course.title}｜课时范围：${ctxInfo.titles || course.title}（共 ${ctxInfo.lessonCount} 讲）`
        return { insert: prompt.slice(0, 2000), toast: T(event).paperTitle }
      }
      const b = id ? st.books.find((x) => x.id === id) : (st.books.find((x) => x.status === 'active') || st.books[0])
      const t = T(event)
      if (!b) return { toast: t.noBook }
      const from = Math.max(0, b.chapterIndex - 2)
      const to = Math.min(b.chapterCount - 1, Math.max(b.chapterIndex, 0))
      const scope = b.chapters.slice(from, to + 1).map((c) => cut(c.title, 60)).join('、') || b.chapter
      const excerpt = (await readChapter(b, Math.min(b.chapterIndex, b.chapterCount - 1))).slice(0, 1200)
      await mutate((s) => {
        s.papers.unshift({ id: uid(), bookId: b.id, bookTitle: b.title, scope, excerpt, at: Date.now(), status: 'pending' })
        s.papers = s.papers.slice(0, 80)
      })
      const prompt = `${t.paperPrompt}\n教材：${b.title}｜范围：${scope}（第 ${from + 1}–${to + 1} 节，共 ${b.chapterCount} 节）｜已学 ${b.done}/${b.chapterCount}${excerpt ? `\n教材片段：\n${excerpt}` : ''}`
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
    // 两个开关只放在插件首页的独立「设置」页签里，不再占用 DSHgo 全局设置（settings.items）。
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
      await mutate((s) => { s.outcome[field] = next ? 'on' : 'off' })
      const t = T(event)
      return { toast: field === 'mindmap' ? (next ? t.mindmapOn : t.mindmapOff) : (next ? t.storyOn : t.storyOff), refresh: 'class-home' }
    }
    // 胶囊开关 -> 真正改写 package.json 的 composer.actions（只保留勾选的最多 2 个）。
    // 延迟 2.5 秒批量落盘，避免连续拨动开关时当前点击回调被判失效。
    const PKG_JSON_PATH = fileURLToPath(new URL('../package.json', import.meta.url))
    const CAP_DEFS = [
      { key: 'capProfile', id: 'cap-profile', label: '学习画像', icon: 'user', handler: (scope, event) => quickProfile(scope, event) },
      { key: 'capQuiz', id: 'cap-quiz', label: '随堂测', icon: 'question', staticEffect: { type: 'insert', text: '/class-quiz ' } },
      { key: 'capMindmap', id: 'cap-mindmap', label: '记忆导图', icon: 'summary', handler: (scope, event) => ({ insert: T(event).mindmapPrompt }) },
      { key: 'capStory', id: 'cap-story', label: '记忆故事', icon: 'note', handler: (scope, event) => ({ insert: T(event).storyPrompt }) },
    ]
    let capWriteTimer = null
    const scheduleCapsuleManifestSync = () => {
      if (capWriteTimer) clearTimeout(capWriteTimer)
      capWriteTimer = setTimeout(async () => {
        capWriteTimer = null
        try {
          const st = await load()
          const picked = CAP_DEFS.filter((c) => st.settings[c.key]).slice(0, 2)
          const pkgJson = JSON.parse(fsRead(PKG_JSON_PATH, 'utf8'))
          const next = picked.map((c) => c.staticEffect
            ? { id: c.id, label: c.label, icon: c.icon, effect: c.staticEffect }
            : { id: c.id, label: c.label, icon: c.icon })
          const cur = pkgJson?.dshGo?.contributes?.['composer.actions'] || []
          if (JSON.stringify(cur) === JSON.stringify(next)) return
          pkgJson.dshGo.contributes['composer.actions'] = next
          fsWrite(PKG_JSON_PATH, JSON.stringify(pkgJson, null, 2) + '\n', 'utf8')
        } catch { /* 文件不可写时保持原胶囊不变 */ }
      }, 2500)
      capWriteTimer.unref?.()
    }
    for (const def of CAP_DEFS) {
      if (!def.staticEffect) api.on(def.id, def.handler)
    }
    const capsuleToggle = (key) => async (scope, event) => {
      const st = await load()
      const cur = !!st.settings[key]
      const next = readToggle(event?.value, key) ?? !cur
      if (next && !cur) {
        const count = ['capProfile', 'capQuiz', 'capMindmap', 'capStory'].filter((k) => st.settings[k]).length
        if (count >= 2) {
          const t = T(event)
          return { toast: t.capsuleFullToast, refresh: true }
        }
      }
      await mutate((s) => { s.settings[key] = next })
      scheduleCapsuleManifestSync()
      return { refresh: true }
    }
    // 状态条横幅通知开关：切换时主动重推所有在线状态条 feed，立即显示或隐藏。
    const stripPushers = new Set()
    const stripNoticeToggle = () => async (scope, event) => {
      const st = await load()
      const next = readToggle(event?.value, 'stripNotice') ?? st.settings.stripNotice === false
      await mutate((s) => { s.settings.stripNotice = next })
      for (const pushStrip of [...stripPushers]) pushStrip()
      return { toast: next ? (zh(event) ? '状态条通知已开启' : 'Strip banner on') : (zh(event) ? '状态条通知已关闭' : 'Strip banner off'), refresh: 'class-home' }
    }

    /**
     * 教学完成判定（思维导图 / 记忆故事自动触发）：
     * - 说明：原生 turn.completed 事件只带 scope/reason/usage，不含回复正文，
     *   因此靠 onBeforeSend 记录用户输入 + 教学轮次来推断，而非解析老师回复。
     * - 未开启任何选项时直接返回 { allow: true }，不记录、不判定、不消耗 token。
     * - 触发条件：至少两轮教学提问、没有待答题、用户明确收尾（如「讲完了」「懂了」）。
     * - 触发方式：把已开启项的提示词 insert 进输入框，由用户确认发送，绝不自动发送。
     */
    const pending = new Map()
    const teaching = new Map()
    api.onBeforeSend((req) => {
      const sid = req?.scope?.sessionId
      const text = String(req?.text ?? '').trim()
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
    // 状态条：当前进度与今日待复习；stripNotice 关闭时 emit(null) 让状态条隐藏。
    api.strip('class-strip', async (scope, emit, caps) => {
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
      await pushStrip()
      stripPushers.add(pushStrip)
      return () => stripPushers.delete(pushStrip)
    })

    // 四个原生面板：首页总览 / 课程课时 / 练习错题 / 教材与试卷（不含画像页）。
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
                    { label: t.course, action: 'goLessons', icon: 'book', style: 'primary' },
                    { label: t.goPapers, action: 'goPapers', icon: 'question' },
                    { label: t.profileSummary, action: 'quickProfile', icon: 'user' },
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
          emit({
            courses: st.courses.length,
            lessons: st.lessons.length,
            done,
            wrongs: st.wrongs.length,
            books: st.books.length,
            mindmapEnabled: st.outcome.mindmap === 'on',
            storyEnabled: st.outcome.story === 'on',
            stripNoticeEnabled: st.settings.stripNotice !== false,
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
        tick()
        return () => {}
      },
      actions: {
        goReview: () => ({ open: 'panel:class-review' }),
        goLessons: () => ({ open: 'panel:class-lessons' }),
        goPapers: () => ({ open: 'panel:class-books' }),
        quickProfile: (scope, event) => quickProfile(scope, event),
        toggleMindmap: outcomeToggle('mindmap'),
        toggleStory: outcomeToggle('story'),
        toggleStripNotice: stripNoticeToggle(),
        toggleCapProfile: capsuleToggle('capProfile'),
        toggleCapQuiz: capsuleToggle('capQuiz'),
        toggleCapMindmap: capsuleToggle('capMindmap'),
        toggleCapStory: capsuleToggle('capStory'),
        openBoard: (scope, event) => {
          const id = event?.value?.id
          const block = cached?.blocks?.[id]
          return block?.title
            ? { insert: `${T(event).explainPrompt}${block.title}` }
            : { toast: T(event).noContent }
        },
      },
    })

    api.panel('class-lessons', {
      view: (scope, caps) => {
        const t = T(caps)
        const canPick = caps?.features?.includes('files')
        if (courseNav.mode === 'lesson') {
          return {
            v: 2,
            type: 'stack',
            title: t.lesson,
            accent: 'teal',
            children: [
              { type: 'actions', items: [{ label: t.backCourse, action: 'backCourse' }] },
              { type: 'text', text: { $: 'data.lessonTitle' }, style: { size: 'title', weight: 'bold' } },
              { type: 'text', text: { $: 'data.lessonSub' }, tone: 'muted' },
              { type: 'callout', text: { $: 'data.lessonBookInfo' }, tone: 'info' },
              { type: 'text', text: t.excerptLabel, tone: 'muted' },
              { type: 'text', text: { $: 'data.lessonExcerpt' } },
              { type: 'actions', items: [
                { label: t.teachLesson, action: 'teachLesson', style: 'primary', icon: 'school' },
                { label: t.practice, action: 'practiceOneLesson', icon: 'refresh' },
                { label: t.markDoneToggle, action: 'toggleLessonDone', icon: 'check' },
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
        if (courseNav.mode === 'course') {
          return {
            v: 2,
            type: 'stack',
            title: t.course,
            accent: 'teal',
            children: [
              { type: 'actions', items: [
                { label: t.backCourses, action: 'backCourses' },
                { label: t.delCourse, action: 'removeCourse' },
              ] },
              { type: 'text', text: { $: 'data.courseName' }, style: { size: 'title', weight: 'bold' } },
              { type: 'progress', label: t.progress, value: { $: 'data.done' }, max: { $: 'data.total' }, caption: { $: 'data.pct' } },
              { type: 'callout', text: { $: 'data.bookSummary' }, tone: { $: 'data.bookTone' } },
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
              { type: 'text', text: t.lessonOutline, style: { size: 'title', weight: 'bold' } },
              { type: 'list', items: { $: 'data.lessonList' } },
              { type: 'emptyState', title: t.emptyLesson },
              { type: 'form', label: t.addLesson, submit: 'addLesson', submitLabel: t.confirmAdd, children: [
                { type: 'textField', label: t.lesson, bind: 'data.draftLesson', placeholder: t.noTopic },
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
            { type: 'emptyState', title: t.emptyCourse },
            { type: 'text', text: t.importBookHint, tone: 'muted' },
            ...(canPick
              ? [{ type: 'actions', items: [{ label: t.importBook, action: 'pickBook', style: 'primary', icon: 'document' }] }]
              : []),
            { type: 'collapsible', label: t.pasteBuildCourse, expanded: !canPick, children: [
              { type: 'form', label: t.bookPaste, submit: 'importPasteBook', submitLabel: t.pasteBuildSubmit, children: [
                { type: 'textField', label: t.bookTitle, bind: 'data.draftBookTitle', placeholder: t.bookTitle },
                { type: 'textField', label: t.bookPaste, bind: 'data.draftBookText', multiline: true, placeholder: t.bookPickHint },
              ] },
            ] },
            { type: 'form', label: t.newCourse, submit: 'addCourse', submitLabel: t.confirmCreate, children: [
              { type: 'textField', label: t.course, bind: 'data.draftCourse', maxLength: COURSE_TITLE_MAX, placeholder: t.newCoursePh },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const tick = async () => {
          const st = await load()
          const t = T(caps)
          if (courseNav.mode === 'lesson') {
            const l = st.lessons.find((x) => x.id === courseNav.lessonId)
            const course = st.courses.find((c) => c.id === courseNav.courseId)
            const book = l?.bookChapterIndex >= 0 ? st.books.find((b) => b.id === course?.bookId) : null
            const ch = book && l.bookChapterIndex < book.chapters.length ? book.chapters[l.bookChapterIndex] : null
            const body = book && ch ? await readChapter(book, l.bookChapterIndex) : ''
            emit({
              lessonTitle: l ? cut(l.title, 60) : t.emptyLesson,
              lessonSub: `${course?.title || ''} · ${l?.done ? t.mastered : t.notStudied}`,
              markDoneToggle: l?.done ? t.markUndo : t.markDone,
              lessonBookInfo: book
                ? `关联教材：${book.title} · 第 ${(l.bookChapterIndex || 0) + 1}/${book.chapterCount} 节「${ch?.title || ''}」`
                : t.noLinkedChapter,
              excerptLabel: body ? t.excerptLabel : '',
              lessonExcerpt: body ? cut(body, 600) + (body.length > 600 ? '…' : '') : '',
            })
            return
          }
          if (courseNav.mode === 'course') {
            let course = st.courses.find((c) => c.id === courseNav.courseId)
            if (!course) course = st.courses[0]
            if (!course) { courseNav.mode = 'list'; return tick() }
            courseNav.courseId = course.id
            const lessons = st.lessons.filter((l) => l.courseId === course.id)
            const done = lessons.filter((l) => l.done).length
            const book = st.books.find((b) => b.id === course.bookId)
            const covered = new Set(lessons.filter((l) => l.bookChapterIndex >= 0).map((l) => l.bookChapterIndex))
            const missing = book ? Math.max(0, book.chapters.length - covered.size) : 0
            emit({
              courseName: cut(course.title, COURSE_TITLE_MAX),
              done,
              total: lessons.length,
              pct: lessons.length ? `${Math.round(done * 100 / lessons.length)}%` : '0%',
              bookSummary: book
                ? `教材：${book.title}（已读 ${book.done}/${book.chapterCount} 节）`
                : t.noCourseBook,
              bookTone: book ? 'info' : 'warn',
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
              draftLesson: '',
            })
            return
          }
          emit({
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
            draftCourse: '',
            draftBookTitle: '',
            draftBookText: '',
          })
        }
        tick()
        return () => {}
      },
      actions: {
        openCourse: (scope, event) => {
          const id = event?.value?.id
          if (!id) return {}
          courseNav.mode = 'course'
          courseNav.courseId = id
          courseNav.lessonId = null
          return { refresh: true }
        },
        backCourses: () => {
          courseNav.mode = 'list'
          courseNav.lessonId = null
          return { refresh: true }
        },
        backCourse: () => {
          courseNav.mode = 'course'
          courseNav.lessonId = null
          return { refresh: true }
        },
        openLesson: async (scope, event) => {
          const id = event?.value?.id
          if (!id) return {}
          courseNav.mode = 'lesson'
          courseNav.lessonId = id
          return { refresh: true }
        },
        addCourse: async (scope, event) => {
          const title = cut(event?.value?.draftCourse, COURSE_TITLE_MAX)
          const t = T(event)
          if (!title) return { toast: t.noTitle }
          let newId = ''
          await mutate((st) => {
            newId = uid()
            st.courses.unshift({ id: newId, title, bookId: '', createdAt: Date.now() })
            st.profile.goals.unshift(title)
            st.profile.goals = st.profile.goals.slice(0, 30)
            st.profile.updatedAt = Date.now()
          })
          courseNav.mode = 'course'
          courseNav.courseId = newId
          return { toast: t.saved, refresh: true }
        },
        removeCourse: async () => {
          const cid = courseNav.courseId
          await mutate((st) => {
            st.courses = st.courses.filter((c) => c.id !== cid)
            st.lessons = st.lessons.filter((l) => l.courseId !== cid)
          })
          courseNav.mode = 'list'
          courseNav.courseId = null
          return { toast: T().removed || '已删除', refresh: true }
        },
        addLesson: async (scope, event) => {
          const title = cut(event?.value?.draftLesson, 80)
          const cid = courseNav.courseId
          const t = T(event)
          if (!title) return { toast: t.noTopic }
          await mutate((st) => {
            st.lessons.push({ id: uid(), courseId: cid, title, done: false, createdAt: Date.now(), bookChapterIndex: -1 })
          })
          return { toast: t.added, refresh: true }
        },
        toggleLessonDone: async (scope, event) => {
          const lid = courseNav.lessonId
          let bookToSync = null
          let chapterIndex = -1
          await mutate((st) => {
            const l = st.lessons.find((x) => x.id === lid)
            if (!l) return
            l.done = !l.done
            if (l.done && l.bookChapterIndex >= 0) {
              const c = st.courses.find((x) => x.id === l.courseId)
              const b = c && st.books.find((x) => x.id === c.bookId)
              if (b && b.chapterIndex <= l.bookChapterIndex) { bookToSync = b.id; chapterIndex = l.bookChapterIndex }
            }
          })
          if (bookToSync) {
            await mutate((st) => {
              const b = st.books.find((x) => x.id === bookToSync)
              if (!b) return
              b.chapterIndex = Math.min(chapterIndex + 1, b.chapterCount - 1)
              b.done = Math.max(b.done || 0, chapterIndex + 1)
              b.chapter = b.chapters[b.chapterIndex]?.title || b.title
              b.lastAt = Date.now()
              b.nextAt = b.done >= b.chapterCount ? 0 : Date.now() + DAY
            })
          }
          return { refresh: true }
        },
        practiceOneLesson: async (scope, event) => {
          const st = await load()
          const l = st.lessons.find((x) => x.id === courseNav.lessonId)
          if (!l) return { toast: T(event).noTopic }
          const course = st.courses.find((c) => c.id === l.courseId)
          let excerpt = ''
          const book = st.books.find((b) => b.id === course?.bookId)
          if (book && l.bookChapterIndex >= 0) excerpt = (await readChapter(book, l.bookChapterIndex)).slice(0, 1200)
          return { insert: `${T(event).practiceTopic}${course ? course.title + ' · ' : ''}${l.title}${excerpt ? `\n教材原文参考：\n${excerpt}` : ''}`.slice(0, 2000) }
        },
        teachLesson: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const l = st.lessons.find((x) => x.id === courseNav.lessonId)
          if (!l) return { toast: t.noTopic }
          const course = st.courses.find((c) => c.id === l.courseId)
          let excerpt = ''
          const book = st.books.find((b) => b.id === course?.bookId)
          if (book && l.bookChapterIndex >= 0) excerpt = (await readChapter(book, l.bookChapterIndex)).slice(0, 1500)
          return { insert: `${t.teachPrompt}${l.title}（来自课程「${course?.title || ''}」）${excerpt ? `\n请优先结合以下教材原文讲解：\n${excerpt}` : ''}`.slice(0, 2000) }
        },
        restyleAnalogy: (scope, event) => ({ insert: `${T(event).restylePrompt}打比方（用生活里的例子类比）` }),
        restyleExample: (scope, event) => ({ insert: `${T(event).restylePrompt}多举 2 个具体例题` }),
        restyleSimple: (scope, event) => ({ insert: `${T(event).restylePrompt}讲得更简单、少术语` }),
        restyleDeep: (scope, event) => ({ insert: `${T(event).restylePrompt}讲深一点，补充原理与推导` }),
        assessCourse: async (scope, event) => {
          const st = await load()
          const course = st.courses.find((c) => c.id === courseNav.courseId)
          if (!course) return { toast: T(event).noCourse }
          const ctxInfo = await buildCourseContext(st, course)
          return { insert: `${T(event).assessPrompt}${course.title}\n大纲：${ctxInfo.titles || course.title}`.slice(0, 2000) }
        },
        cheatSheet: async (scope, event) => {
          const st = await load()
          const course = st.courses.find((c) => c.id === courseNav.courseId)
          if (!course) return { toast: T(event).noCourse }
          const ctxInfo = await buildCourseContext(st, course)
          return { insert: `${T(event).cheatPrompt}${course.title}\n大纲：${ctxInfo.titles || course.title}${ctxInfo.excerpt ? `\n${ctxInfo.excerpt}` : ''}`.slice(0, 2000) }
        },
        courseMindmap: async (scope, event) => {
          const st = await load()
          const course = st.courses.find((c) => c.id === courseNav.courseId)
          if (!course) return { toast: T(event).noCourse }
          const ctxInfo = await buildCourseContext(st, course)
          return { insert: `${T(event).courseMindmapPrompt}${course.title}\n大纲：${ctxInfo.titles || course.title}`.slice(0, 2000) }
        },
        practiceCourse: async (scope, event) => {
          const st = await load()
          const t = T(event)
          const course = st.courses.find((c) => c.id === courseNav.courseId)
          if (!course) return { toast: t.noCourse }
          const ctxInfo = await buildCourseContext(st, course)
          const weak = st.wrongs.slice(0, 5).map((w) => cut(w.question, 60)).join('；')
          return { insert: `${t.practiceTopic}${course.title} 综合复习（覆盖：${ctxInfo.titles}）${weak ? `\n请优先融入以下薄弱错题知识点：${weak}` : ''}`.slice(0, 2000) }
        },
        paperCourse: (scope, event) => makePaper(null, event, courseNav.courseId),
        fillChapters: async (scope, event) => {
          const t = T(event)
          const cid = courseNav.courseId
          let added = 0
          await mutate((st) => {
            const course = st.courses.find((c) => c.id === cid)
            const book = st.books.find((b) => b.id === course?.bookId)
            if (book) added = syncBookLessons(st, book, cid)
          })
          return { toast: added ? `${t.added} ${added}` : t.noMissing, refresh: true }
        },
        advanceBook: async (scope, event) => {
          const st = await load()
          const course = st.courses.find((c) => c.id === courseNav.courseId)
          return course?.bookId ? advanceBook(course.bookId, event) : { toast: T(event).noBook }
        },
        pickBook: () => ({ type: 'pickFile', action: 'import-textbook', maxFiles: 1 }),
        pasteHint: (scope, event) => ({ toast: T(event).bookNeedFiles }),
        importPasteBook: async (scope, event) => addBook(event?.value?.draftBookTitle, event?.value?.draftBookText, event),
      },
    })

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
            { type: 'emptyState', title: t.emptyWrong },
            { type: 'actions', items: [
              { label: t.practice, action: 'promptReview', style: 'primary', icon: 'refresh' },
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
          emit({
            dueText: due.length ? `${t.today} ${due.length} ${t.due}` : t.emptyReview,
            dueTone: due.length ? 'warn' : 'good',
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
        tick()
        return () => {}
      },
      actions: {
        promptReview: (scope, event) => ({ insert: T(event).reviewPrompt }),
        openItem: async (scope, event) => {
          const { kind, id } = event?.value || {}
          const st = await load()
          const t = T(event)
          if (kind === 'wrong') {
            const w = st.wrongs.find((x) => x.id === id)
            if (w) return { insert: `${t.cardWrong}：${cut(w.question, 200)}\n${t.fix}：` }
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
          return { refresh: 'class-review' }
        },
      },
    })

    // 教材与试卷面板：文件选择器仅在 App 协商 files 能力时显示，
    // 否则回退到「粘贴教材正文」表单；同时提供学完补生成入口。
    api.panel('class-books', {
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
              { label: t.newPaperByBook, action: 'makePaper', style: 'primary', icon: 'question' },
              { label: t.newPaperByCourse, action: 'makePaperByCourse', icon: 'book' },
            ] },
            { type: 'list', items: { $: 'data.paperList' } },
            { type: 'emptyState', title: t.paperNone },
            { type: 'text', text: t.paperGradeHint, tone: 'muted' },
            { type: 'actions', items: [
              { label: t.paperExport, action: 'exportPaper', icon: 'copy' },
              { label: t.makeMindmap, action: 'afterMindmap', icon: 'diagram' },
              { label: t.makeStory, action: 'afterStory', icon: 'book' },
            ] },
          ],
        }
      },
      data: (scope, emit, caps) => {
        const tick = async () => {
          const st = await load()
          const t = T(caps)
          emit({
            paperList: st.papers.slice(0, 30).map((p) => ({
              title: cut(p.scope || p.bookTitle || t.paperTitle, 40),
              subtitle: `${p.status === 'graded' ? t.paperDone : t.paperPending} · ${new Date(p.at || Date.now()).toLocaleDateString()}`,
              trailing: t.viewPaper,
              action: { id: 'copyPaper', args: { id: p.id } },
            })),
          })
        }
        tick()
        return () => {}
      },
      actions: {
        makePaper: (scope, event) => makePaper(null, event),
        makePaperByCourse: async (scope, event) => {
          const st = await load()
          const course = st.courses[0]
          return course ? makePaper(null, event, course.id) : { toast: T(event).noCourse }
        },
        copyPaper: (scope, event) => {
          const id = event?.value?.id
          return load().then((st) => {
            const p = st.papers.find((x) => x.id === id)
            if (!p?.text) return { toast: T(event).paperNotSaved }
            return { copy: cut(p.text, 8000), toast: T(event).copiedPaper }
          })
        },
        exportPaper: async (scope, event) => {
          const st = await load()
          const p = st.papers.find((x) => x.text) || st.papers[0]
          const t = T(event)
          if (!p) return { toast: t.nothingExport }
          const text = cut(p.text || `# ${p.bookTitle}\n${p.excerpt || ''}`, 8000)
          return { copy: text, toast: t.exported }
        },
        afterMindmap: (scope, event) => ({ insert: T(event).mindmapPrompt }),
        afterStory: (scope, event) => ({ insert: T(event).storyPrompt }),
      },
    })

    // 文件选择回调：    // 文件选择回调：回调结束后句柄即失效，必须在 await 内完成 readPickedFile 与解析。
    const handlePick = async (scope, event) => {
      const t = T(event)
      const files = event?.value?.files || []
      if (event?.value?.status !== 'selected' || !files.length) return {}
      const f = files[0]
      if (f.bytes > 8 * 1024 * 1024) return { toast: t.bookTooLarge }
      let buf
      try { buf = await api.readPickedFile(f.handle) } catch { return { toast: t.bookReadFail } }
      let text
      try { text = await extractBook(f.name, buf, f.mediaType) } catch { return { toast: t.bookReadFail } }
      if (!text) return { toast: t.bookEmpty }
      return addBook(f.name.replace(/\.[^.]+$/, ''), text, event)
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
      return { toast: t.saved }
    })

    api.on('cmd-start', (scope, event) => ({ insert: T(event).askPrompt }))
    api.on('cmd-quiz', (scope, event) => ({ insert: T(event).quizPrompt }))
    api.on('cmd-explain', (scope, event) => ({ insert: T(event).explainPrompt }))
    api.on('cmd-paper', (scope, event) => makePaper(null, event))
    api.on('import-textbook', (scope, event) => handlePick(scope, event))
    api.on('session-profile', (scope, event) => quickProfile(scope, event))
    // 原生胶囊「记忆导图」：只把导图提示词放进输入框，绝不自动发送。
    api.on('mindmap-capsule', (scope, event) => ({ insert: T(event).mindmapPrompt }))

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
      if (isFinal) {
        const t = T(locale)
        const prompt = [
          st.outcome.mindmap === 'on' ? t.mindmapPrompt : '',
          st.outcome.story === 'on' ? t.storyPrompt : '',
        ].filter(Boolean).join('\n')
        return { insert: prompt.slice(0, 2000), toast: t.chooseAfter }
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
            s.profile.updatedAt = Date.now()
          })
          progressChanged = true
        } else if (hits && book.chapterIndex < book.chapterCount - 1) {
          await advanceBook(book.id, { locale: p?.scope?.locale ?? p?.locale })
          progressChanged = true
        }
      }
      await mutate((s) => {
        const block = (s.blocks ??= {})
        if (isPaper) {
          s.papers.unshift({
            id: uid(), bookId: book?.id || '', bookTitle: book?.title || '',
            scope: cut(parsed.title, 80), text: cut(text, 18000), at: Date.now(),
          })
          s.papers = s.papers.slice(0, 80)
        } else if (isGrading) {
          const latest = s.papers.find((x) => x.status === 'pending') || s.papers[0]
          if (latest) {
            latest.text = `${latest.text || ''}\n\n---\n${cut(text, 16000)}`.slice(0, 18000)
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
      await pushNote(p?.scope || {}, { kind: 'turn', text: cut(parsed.title || topic, 120) })
    })
  })
}
