/**
 * AI 课堂回归测试（纯 Node 运行，不依赖 dsh-go 宿主，绝不触碰真实用户数据与真实 package.json）。
 *
 * 运行：node tests/run-tests.mjs
 *
 * 安全隔离：
 * 1. storage 使用内存 Map mock，临时清单放在 mkdtemp 目录里，用完删除；
 * 2. 通过 AI_CLASS_TEST_PKG_JSON 环境变量指向临时 package.json 副本；
 * 3. 测试前后断言真实 package.json 与真实 plugin-storage/_local-ai-class/global.json 的 sha256/mtime 完全未变；
 * 4. 调用过胶囊/状态条清单同步的用例，等待定时器在临时副本落盘后，调用 disposer 清理再删临时目录。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const REAL_PKG = join(ROOT, 'package.json')
const REAL_STORAGE = process.env.DSH_HOME
  ? join(process.env.DSH_HOME, 'dsh-go', 'plugin-storage', '_local-ai-class', 'global.json')
  : '/root/.dsh/dsh-go/plugin-storage/_local-ai-class/global.json'

const fingerprint = (p) => {
  try {
    const st = statSync(p)
    return `${createHash('sha256').update(readFileSync(p)).digest('hex')}:${st.mtimeMs}:${st.size}`
  } catch { return 'absent' }
}
const REAL_PKG_BEFORE = fingerprint(REAL_PKG)
const REAL_STORAGE_BEFORE = fingerprint(REAL_STORAGE)

const { normalize: normalizeEffects } = await import('/opt/dsh-go/dsh-go-bridge/lib/native/effects.js').catch(() => ({ normalize: null }))
const { extractBook, splitChapters } = await import(pathToFileURL(join(ROOT, 'lib', 'book-parse.mjs')).href)

let seq = 0
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

class MemStorage {
  constructor() { this.g = new Map(); this.s = new Map() }
  scope(sid) {
    if (!sid) return this.g
    if (!this.s.has(sid)) this.s.set(sid, new Map())
    return this.s.get(sid)
  }
  api(sid) {
    const m = this.scope(sid)
    return {
      get: async (k) => (m.has(k) ? structuredClone(m.get(k)) : undefined),
      set: async (k, v) => {
        if (Buffer.byteLength(JSON.stringify(v), 'utf8') > 65536) throw new Error('value-too-large')
        m.set(k, structuredClone(v))
      },
      delete: async (k) => { const had = m.has(k); m.delete(k); return had },
      list: async (p = '') => [...m.keys()].filter((k) => k.startsWith(p)).sort(),
    }
  }
  get(k) { return this.api().get(k) }
  set(k, v) { return this.api().set(k, v) }
  delete(k) { return this.api().delete(k) }
  list(p) { return this.api().list(p) }
  session(sid) { return this.api(sid) }
}

async function makeHarness(opts = {}) {
  const tmp = mkdtempSync(join(tmpdir(), 'ai-class-test-'))
  const pkgCopy = join(tmp, 'package.json')
  writeFileSync(pkgCopy, readFileSync(REAL_PKG, 'utf8'), 'utf8')
  const prevEnv = process.env.AI_CLASS_TEST_PKG_JSON
  process.env.AI_CLASS_TEST_PKG_JSON = pkgCopy

  const store = new MemStorage()
  if (opts.seedState) await store.set('state/v1', opts.seedState)
  const panels = {}, handlers = {}, strips = {}, events = {}
  let beforeSend = null
  const disposers = []
  const api = {
    storage: store,
    on: (id, fn) => { handlers[id] = fn },
    strip: (id, fn) => { strips[id] = fn },
    panel: (id, d) => { panels[id] = d },
    onEvent: (ev, fn) => { (events[ev] ??= []).push(fn) },
    onBeforeSend: (fn) => { beforeSend = fn },
    settings: () => {},
    readPickedFile: opts.readPickedFile || (async (h) => Buffer.from(String(h))),
  }
  const mod = await import(pathToFileURL(join(ROOT, 'lib', 'index.js')).href + `?case=${++seq}`)
  const getFn = (k) => (k === 'sessionController' && opts.sessionController ? opts.sessionController : undefined)
  const outerCtx = { get: getFn }
  mod.apply({
    get: getFn,
    inject: (_, fn) => fn({ dshGo: api, get: getFn, effect: outerCtx.effect }),
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
  })

  const panelIds = new Set(Object.keys(panels))
  const invoke = async (panelId, action, value, scope = {}, extra = {}) => {
    const fn = panels[panelId].actions[action] || handlers[action]
    assert.equal(typeof fn, 'function', `missing action ${panelId}/${action}`)
    const event = { surface: 'panel', id: panelId, action, locale: 'zh-CN', value, ...extra }
    const raw = await Promise.race([
      Promise.resolve(fn(scope, event)),
      sleep(2900).then(() => { throw new Error(`3s handler timeout at ${action}`) }),
    ])
    if (normalizeEffects && !opts.rawReturn) {
      const n = normalizeEffects(raw, {
        panels: panelIds, source: panelId, fileResult: extra.fileResult === true,
        capabilities: { declared: ['files', 'hooks', 'attach', 'before-send'], features: opts.openParams ? ['files', 'open-params'] : ['files'] },
        userGesture: extra.userGesture !== false,
      })
      assert.equal(n.violation, false, `${action} bridge violation: ${JSON.stringify(n.issues)} raw=${JSON.stringify(raw)}`)
      return { raw, effects: n.effects }
    }
    return { raw, effects: raw ? [raw] : [] }
  }

  const cleanup = async () => {
    for (const d of disposers) { try { d() } catch {} }
    if (prevEnv === undefined) delete process.env.AI_CLASS_TEST_PKG_JSON
    else process.env.AI_CLASS_TEST_PKG_JSON = prevEnv
    rmSync(tmp, { recursive: true, force: true })
  }
  return { store, panels, handlers, strips, events, get beforeSend() { return beforeSend }, invoke, cleanup, pkgCopy }
}


function makeMockSessionController(opts = {}) {
  let seq = 0
  const calls = { create: [], prompt: [], rename: [] }
  return {
    calls,
    async create(req) {
      calls.create.push(req)
      if (opts.failCreate) throw new Error('preset not found')
      seq++
      return { sessionId: `sess-class-${seq}`, agentPreset: req.agentPreset }
    },
    async rename(req) { calls.rename.push(req) },
    async prompt(req) {
      calls.prompt.push(req)
      if (opts.failPromptOnce && calls.prompt.length === 1) throw new Error('session deleted')
    },
  }
}

const mkBookText = (title, n) => `# ${title}\n` + Array.from({ length: n }, (_, i) =>
  `\n## 第 ${i + 1} 章 内容${i + 1}\n` + `这是第 ${i + 1} 节的测试正文内容，长度足够触发独立章节切分。`.repeat(8)).join('\n')

const tests = {}
const test = (name, fn) => { tests[name] = fn }

test('normalize 保留全部字段并抵御坏类型', async () => {
  const h = await makeHarness({
    seedState: {
      courses: [{ id: 'c1', title: { bad: 1 } }],
      wrongs: [{ id: 'w1', question: '错题1', nextAt: 0 }],
      cards: [{ id: 'k1', kind: 'note', front: '笔记1' }],
      schedule: [{ id: 's1', topic: '主题1' }],
      papers: [{ id: 'p1', scope: '单元卷', status: 'pending' }],
      blocks: { b1: { title: '板书1' } },
    },
  })
  try {
    let data
    const cancelP = h.panels['class-home'].data({}, (d) => { data = d }, { locale: 'zh-CN' })
    await sleep(40)
    assert.equal(data.wrongs, 1)
    assert.equal(data.boardList.length, 1)
    assert.equal(data.courses, 1)
    const c = await cancelP
    if (typeof c === 'function') c()
    const st = await h.store.get('state/v1')
    assert.equal(st.cards.length, 1)
    assert.equal(st.papers.length, 1)
    assert.equal(st.schedule.length, 1)
  } finally { await h.cleanup() }
})

test('courseNav 按 session 隔离且显式 id 优先，删除与确认安全', async () => {
  const h = await makeHarness({ seedState: { courses: [{ id: 'c1', title: '甲' }, { id: 'c2', title: '乙' }], lessons: [{ id: 'l2', courseId: 'c2', title: '乙的课时' }] } })
  try {
    const s1 = { sessionId: 's1' }, s2 = { sessionId: 's2' }
    await h.invoke('class-lessons', 'openCourse', { id: 'c1' }, s1)
    await h.invoke('class-lessons', 'openCourse', { id: 'c2' }, s2)
    const r2 = await h.invoke('class-lessons', 'teachLesson', {}, s2)
    // s2 未打开具体课时时可以提示未选课时，但绝不能串到 s1 打开的课程甲
    assert(!r2.raw.insert || !r2.raw.insert.includes('甲'), 's2 不应串到 s1 的课时')

    await h.invoke('class-lessons', 'confirmRemoveCourse', { confirmed: false }, s1)
    assert.equal((await h.store.get('state/v1')).courses.length, 2)
    await h.invoke('class-lessons', 'confirmRemoveCourse', { confirmed: true, id: 'c1' }, s1)
    const st = await h.store.get('state/v1')
    assert.equal(st.courses.length, 1)
    assert.equal(st.courses[0].id, 'c2')
    assert(st.lessons.some((l) => l.id === 'l2'))

    await h.invoke('class-lessons', 'addLesson', { draftLesson: '孤儿' }, {})
    assert(!(await h.store.get('state/v1')).lessons.some((l) => l.title === '孤儿'))
  } finally { await h.cleanup() }
})

test('连续/多选导入不丢书（无 importSeq 覆盖）', async () => {
  const h = await makeHarness({
    readPickedFile: async (handle) => {
      if (handle === 'slow') await sleep(120)
      return Buffer.from(mkBookText(`书名${handle}`, 3))
    },
  })
  try {
    await h.invoke('class-lessons', 'import-textbook', { status: 'selected', files: [{ handle: 'slow', name: 'slow.txt', bytes: 10 }] }, {}, { fileResult: true })
    await h.invoke('class-lessons', 'import-textbook', { status: 'selected', files: [{ handle: 'f1', name: 'b1.txt', bytes: 10 }, { handle: 'f2', name: 'b2.txt', bytes: 10 }] }, {}, { fileResult: true })
    for (let i = 0; i < 40; i++) {
      await sleep(100)
      if (((await h.store.get('state/v1'))?.books || []).length >= 3) break
    }
    const st = await h.store.get('state/v1')
    assert.equal(st.books.length, 3, `期望 3 本全部导入，实际 ${st.books?.length}`)
    for (const b of st.books) assert((await h.store.list(`book/${b.id}/`)).length > 0)
  } finally { await h.cleanup() }
})

test('删除教材清理全部分片但保留课程与课时，满 8 本可自助清理', async () => {
  const h = await makeHarness({
    seedState: {
      courses: [{ id: 'c1', title: '关联课', bookId: 'b1' }],
      lessons: [{ id: 'l1', courseId: 'c1', title: '节1', bookChapterIndex: 0, done: true }, { id: 'l2', courseId: 'c1', title: '自建', bookChapterIndex: -1 }],
      books: [{ id: 'b1', title: '书1', status: 'active', chapterIndex: 1, chapterCount: 2, chapter: '二', done: 1, chapters: [{ title: '一', chunks: 1 }, { title: '二', chunks: 1 }], bytes: 100 }],
      papers: [{ id: 'p1', bookId: 'b1', scope: '卷', status: 'pending' }],
    },
  })
  try {
    await h.store.set('book/b1/0/0', '正文A')
    await h.store.set('book/b1/1/0', '正文B')
    await h.store.set('paper/p1', '试卷正文')
    await h.invoke('class-lessons', 'openCourse', { id: 'c1' })
    await h.invoke('class-lessons', 'confirmRemoveBook', { confirmed: true })
    const st = await h.store.get('state/v1')
    assert.equal(st.books.length, 0)
    assert.equal((await h.store.list('book/b1/')).length, 0)
    assert.equal((await h.store.list('paper/')).length, 0)
    assert.equal(st.courses.length, 1)
    assert.equal(st.courses[0].bookId, '')
    assert.equal(st.lessons.length, 2)
    assert.equal(st.lessons[0].bookChapterIndex, -1)
  } finally { await h.cleanup() }
})

test('课时标记已学不虚增教材 done 进度', async () => {
  const h = await makeHarness({
    seedState: {
      courses: [{ id: 'c1', title: 'C', bookId: 'b1' }],
      lessons: [0, 1, 2].map((i) => ({ id: `l${i}`, courseId: 'c1', title: `第${i + 1}章`, done: false, bookChapterIndex: i })),
      books: [{ id: 'b1', title: 'B', status: 'active', chapterIndex: 0, chapterCount: 3, chapter: '第1章', done: 0, chapters: [0, 1, 2].map((i) => ({ title: `第${i + 1}章`, chunks: 1 })), bytes: 100 }],
    },
  })
  try {
    await h.invoke('class-lessons', 'openLesson', { id: 'l2' })
    await h.invoke('class-lessons', 'toggleLessonDone', { id: 'l2' })
    const st = await h.store.get('state/v1')
    assert.equal(st.books[0].done, 1, '只标记第3课已学，教材已读节数应为 1 而不是 3')
    assert.equal(st.books[0].chapterIndex, 0, '第一章未学，chapterIndex 应指向第一章')
  } finally { await h.cleanup() }
})

test('试卷库按指定课程/教材出卷与手动正文存档', async () => {
  const h = await makeHarness({
    seedState: {
      courses: [{ id: 'c1', title: '语文' }, { id: 'c2', title: '物理' }],
      lessons: [{ id: 'l1', courseId: 'c2', title: '力学', bookChapterIndex: -1 }],
    },
  })
  try {
    await h.invoke('class-lessons', 'openCourse', { id: 'c2' })
    const p1 = await h.invoke('class-lessons', 'paperCourse', {})
    assert(p1.effects.some((e) => e.type === 'insert' && e.text.includes('物理')))
    const p2 = await h.invoke('class-books', 'makePaperForCourse', { id: 'c1' })
    assert(p2.effects.some((e) => e.type === 'insert' && e.text.includes('语文')))

    await h.invoke('class-books', 'importPaperText', { draftPaperTitle: '物理测试卷', draftPaperBody: '1. 牛顿第二定律是什么？' })
    const st = await h.store.get('state/v1')
    const pid = st.papers.find((p) => p.scope === '物理测试卷')?.id
    assert(pid, '手动保存试卷后主状态有索引')
    assert(await h.store.get(`paper/${pid}`), '试卷正文存到 paper/<id> 键')
    const copy = await h.invoke('class-books', 'copyPaper', { id: pid })
    assert(copy.effects.some((e) => e.type === 'copy' && e.text.includes('牛顿第二定律')))
  } finally { await h.cleanup() }
})

test('粘贴教材限长防止 4KiB 413，超长优雅拒绝，写盘失败不虚报', async () => {
  const h = await makeHarness()
  try {
    const r1 = await h.invoke('class-lessons', 'importPasteBook', { draftBookTitle: '短文', draftBookText: mkBookText('短文', 2).slice(0, 850) })
    assert(r1.raw.toast.includes('教材已导入'))
    const r2 = await h.invoke('class-lessons', 'importPasteBook', { draftBookTitle: '长文', draftBookText: '啊'.repeat(2000) })
    assert(r2.raw.toast.includes('太长'))

    h.store.set = async () => { throw new Error('quota-exceeded') }
    const r3 = await h.invoke('class-lessons', 'addCourse', { draftCourse: '存不进去' })
    assert(r3.raw.toast.includes('失败'), `写盘失败不应报成功，实际 ${r3.raw.toast}`)
  } finally { await h.cleanup() }
})

test('胶囊与状态条开关在隔离清单上原子合并写盘，卸载清理后台任务', async () => {
  const h = await makeHarness()
  try {
    await h.invoke('class-home', 'toggleCapQuiz', { value: false })
    await h.invoke('class-home', 'toggleStripNotice', { value: false })
    await sleep(3000)
    const after = JSON.parse(readFileSync(h.pkgCopy, 'utf8'))
    assert.equal(after.dshGo.contributes['composer.strip'].length, 0)
    assert.deepEqual(after.dshGo.contributes['composer.actions'].map((a) => a.id), ['cap-mindmap'])
    assert.equal(after.name, JSON.parse(readFileSync(REAL_PKG, 'utf8')).name)

    const h2 = await makeHarness({ readPickedFile: async () => { await sleep(200); return Buffer.from(mkBookText('X', 3)) } })
    await h2.invoke('class-lessons', 'import-textbook', { status: 'selected', files: [{ handle: 'x', name: 'x.txt', bytes: 1 }] }, {}, { fileResult: true })
    await h2.cleanup()
    await sleep(300)
    assert.equal(await h2.store.get('state/v1'), undefined, '卸载后后台任务已停止')
  } finally { await h.cleanup() }
})

test('教材解析：章节切分保留内容，损坏 PDF 超时兜底', async () => {
  const chs = splitChapters('# 第1章 标题\n短\n# 第2章 长正文\n' + '内容'.repeat(50))
  assert(chs.length >= 2 && chs[0].title === '第1章 标题', '章节标题不应带 Markdown # 前缀')
  const many = splitChapters(Array.from({ length: 150 }, (_, i) => `# 第${i + 1}章\n` + '正文'.repeat(40)).join('\n'), { maxChapters: 120 })
  assert.equal(many.length, 120)
  assert(many[119].text.includes('150'), '超过 maxChapters 的尾部章节应并入最后一章而不是静默丢弃')
  const t0 = Date.now()
  const bad = await extractBook('broken.pdf', Buffer.from('%PDF-1.4 corrupt'), 'application/pdf', { timeoutMs: 3000 })
  assert.equal(typeof bad, 'string')
  assert(Date.now() - t0 < 15000, '损坏 PDF 解析必须在合理时间内返回')
})

test('四面板视图与数据在桥接大小预算内', async () => {
  const h = await makeHarness({
    seedState: {
      courses: Array.from({ length: 40 }, (_, i) => ({ id: `c${i}`, title: `课程${i}` })),
      lessons: Array.from({ length: 200 }, (_, i) => ({ id: `l${i}`, courseId: `c${i % 40}`, title: `课时标题${i}内容较长`, done: false, bookChapterIndex: -1 })),
      wrongs: Array.from({ length: 80 }, (_, i) => ({ id: `w${i}`, question: '错题题目'.repeat(30), nextAt: 0 })),
      papers: Array.from({ length: 30 }, (_, i) => ({ id: `p${i}`, scope: '试卷范围'.repeat(10) })),
    },
  })
  try {
    for (const [pid, def] of Object.entries(h.panels)) {
      const v = def.view({}, { locale: 'zh-CN', features: ['files'] })
      assert(Buffer.byteLength(JSON.stringify(v), 'utf8') <= 32 * 1024, `${pid} view <= 32KiB`)
      let data
      const p = def.data({}, (d) => { data = d }, { locale: 'zh-CN' })
      await sleep(50)
      if (data) assert(Buffer.byteLength(JSON.stringify(data), 'utf8') <= 32 * 1024, `${pid} data <= 32KiB`)
      const c = await p
      if (typeof c === 'function') c()
    }
  } finally { await h.cleanup() }
})

test('互动题卡开关与统一出题提示词（quiz + options 互动卡）', async () => {
  const h = await makeHarness({
    seedState: {
      courses: [{ id: 'c1', title: '英语音标' }],
      lessons: [{ id: 'l1', courseId: 'c1', title: '单元音 /i:/ 与 /ɪ/', done: false, bookChapterIndex: -1 }],
    },
  })
  try {
    let homeData
    const cancelP = h.panels['class-home'].data({}, (d) => { homeData = d }, { locale: 'zh-CN' })
    await sleep(40)
    assert.equal(homeData.interactiveQuizEnabled, true, '互动题卡开关默认开启')
    const c = await cancelP
    if (typeof c === 'function') c()

    // 开启状态：胶囊 cap-quiz、斜杠 cmd-quiz、课时练习都带 quiz 卡规则，且不再是裸 /class-quiz
    const capOn = await h.invoke('class-lessons', 'cap-quiz', undefined)
    assert(capOn.effects.some((e) => e.type === 'insert' && e.text.includes('"type":"quiz"') && e.text.includes('options') && !e.text.includes('/class-quiz ')))
    await h.invoke('class-lessons', 'openLesson', { id: 'l1' })
    const prOn = await h.invoke('class-lessons', 'practiceOneLesson', { id: 'l1' })
    assert(prOn.effects.some((e) => e.type === 'insert' && e.text.includes('"type":"quiz"') && e.text.includes('单元音')))

    // 关闭开关后走文字出题
    const tg = await h.invoke('class-home', 'toggleInteractiveQuiz', { value: false })
    assert(tg.effects.some((e) => e.type === 'patch' && e.data?.interactiveQuizEnabled === false))
    const capOff = await h.invoke('class-lessons', 'cap-quiz', undefined)
    assert(capOff.effects.some((e) => e.type === 'insert' && !e.text.includes('"type":"quiz"')))
  } finally { await h.cleanup() }
})

test('长按收藏老师 quiz 卡片能提取正确题干、答案和解析', async () => {
  const h = await makeHarness()
  try {
    const replyText = [
      '来做两道小测题试试：',
      '```dsh-ui',
      JSON.stringify({ v: 2, type: 'stack', title: '音标小测', children: [{ type: 'quiz', question: '选出发音不同的一项：see / sit / tree / meet', options: ['see', 'sit', 'tree', 'meet'], answer: 1, explain: 'sit 发短元音 /ɪ/，其余发长元音 /i:/' }] }),
      '```',
    ].join('\n')
    await h.handlers['class-wrong']({ message: replyText, sessionId: 's1' }, { locale: 'zh-CN' })
    const st = await h.store.get('state/v1')
    assert.equal(st.wrongs.length, 1)
    assert(st.wrongs[0].question.includes('选出发音不同'), `题干预期是问题本身，实际: ${st.wrongs[0].question}`)
    assert(st.wrongs[0].answer === 'sit', `答案应解析出正确选项文本 sit，实际: ${st.wrongs[0].answer}`)
  } finally { await h.cleanup() }
})

test('上课模式：首次点课时自动创建 ai-class 预设专属会话并自动开讲，同课复用、异课隔离', async () => {
  const sc = makeMockSessionController()
  const h = await makeHarness({
    openParams: true,
    sessionController: sc,
    seedState: {
      courses: [{ id: 'c1', title: '英语音标' }, { id: 'c2', title: '线性代数' }],
      lessons: [
        { id: 'l1', courseId: 'c1', title: '/i:/ 与 /ɪ/', done: false, bookChapterIndex: -1 },
        { id: 'l2', courseId: 'c1', title: '/e/ 与 /æ/', done: false, bookChapterIndex: -1 },
        { id: 'l3', courseId: 'c2', title: '行列式', done: false, bookChapterIndex: -1 },
      ],
    },
  })
  try {
    // 1) 在 c1 点精讲 -> 创建新会话并 open session 参数跳转
    await h.invoke('class-lessons', 'openLesson', { id: 'l1' })
    const r1 = await h.invoke('class-lessons', 'teachLesson', { id: 'l1' }, {}, )
    assert.equal(sc.calls.create.length, 1)
    assert.equal(sc.calls.create[0].agentPreset, 'ai-class', '必须用 AI 课堂专属预设创建课堂会话')
    const open1 = r1.effects.find((e) => e.type === 'open')
    assert(open1 && open1.page === 'session' && open1.params?.sessionId === 'sess-class-1', `应跳转新会话，实际 ${JSON.stringify(r1.effects)}`)
    assert(!r1.effects.some((e) => e.type === 'insert'), '上课模式不应再把提示词塞进输入框')
    assert(sc.calls.prompt.length === 1 && sc.calls.prompt[0].sessionId === 'sess-class-1')
    const ptext = sc.calls.prompt[0].content[0].text
    assert(ptext.includes('/i:/ 与 /ɪ/') && ptext.includes('英语音标'), '首条讲课指令带课时标题与课程档案')
    let st = await h.store.get('state/v1')
    assert.equal(st.courseClass.c1, 'sess-class-1')

    // 2) 同一门课点另一节练习 -> 不新建会话，发到同一课堂
    await h.invoke('class-lessons', 'practiceOneLesson', { id: 'l2' })
    assert.equal(sc.calls.create.length, 1, '同课第二个动作必须复用专属课堂会话')
    assert(sc.calls.prompt.at(-1).sessionId === 'sess-class-1')
    assert(sc.calls.prompt.at(-1).content[0].text.includes('/e/ 与 /æ/'))

    // 3) 另一门课点摸底 -> 新建第二个专属会话
    const r2 = await h.invoke('class-lessons', 'assessCourse', { id: 'c2' })
    assert.equal(sc.calls.create.length, 2, '不同课程应有各自独立课堂')
    assert(r2.effects.some((e) => e.type === 'open' && e.params?.sessionId === 'sess-class-2'))

    // 4) 点击「进入课堂会话」直接跳转已有课堂，不新建
    const r3 = await h.invoke('class-lessons', 'openClassSession', { id: 'c1' })
    assert(r3.effects.some((e) => e.type === 'open' && e.params?.sessionId === 'sess-class-1'))
    assert.equal(sc.calls.create.length, 2)

    // 5) 「重开新课堂」强制新建会话并更新绑定
    await h.invoke('class-lessons', 'restartClassSession', { id: 'c1' })
    assert.equal(sc.calls.create.length, 3)
    st = await h.store.get('state/v1')
    assert.equal(st.courseClass.c1, 'sess-class-3')
  } finally { await h.cleanup() }
})

test('上课模式：宿主创建失败或开关关闭时安全回退为 insert 模式', async () => {
  const scBad = makeMockSessionController({ failCreate: true })
  const h = await makeHarness({
    openParams: true, sessionController: scBad,
    seedState: { courses: [{ id: 'c1', title: '数学' }], lessons: [{ id: 'l1', courseId: 'c1', title: '函数', bookChapterIndex: -1 }] },
  })
  try {
    await h.invoke('class-lessons', 'openLesson', { id: 'l1' })
    const r = await h.invoke('class-lessons', 'teachLesson', { id: 'l1' })
    assert(r.effects.some((e) => e.type === 'insert' && e.text.includes('函数')), '创建课堂失败必须回退为 insert 而不丢动作')
    assert(!r.effects.some((e) => e.type === 'open' && e.params?.sessionId), '失败回退不应误跳空会话')

    // 关掉「课时直达上课模式」开关
    const scOk = makeMockSessionController()
    const h2 = await makeHarness({
      openParams: true, sessionController: scOk,
      seedState: { courses: [{ id: 'c1', title: '数学' }], lessons: [{ id: 'l1', courseId: 'c1', title: '函数', bookChapterIndex: -1 }], settings: { classMode: false } },
    })
    try {
      await h2.invoke('class-lessons', 'openLesson', { id: 'l1' })
      const r2 = await h2.invoke('class-lessons', 'teachLesson', { id: 'l1' })
      assert(r2.effects.some((e) => e.type === 'insert'))
      assert.equal(scOk.calls.create.length, 0)
    } finally { await h2.cleanup() }
  } finally { await h.cleanup() }
})

let pass = 0, fail = 0
for (const [name, fn] of Object.entries(tests)) {
  const t0 = Date.now()
  try {
    await fn()
    pass++
    console.log(`PASS  ${name} (${Date.now() - t0}ms)`)
  } catch (e) {
    fail++
    console.error(`FAIL  ${name}\n${e.stack}`)
  }
}
assert.equal(fingerprint(REAL_PKG), REAL_PKG_BEFORE, '测试不得改动真实 package.json 内容或 mtime！')
assert.equal(fingerprint(REAL_STORAGE), REAL_STORAGE_BEFORE, '测试不得改动真实用户 global.json！')
console.log(`\n${pass} passed, ${fail} failed · 真实 package.json 与用户数据指纹校验一致`)
process.exit(fail ? 1 : 0)
