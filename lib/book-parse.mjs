/**
 * 教材解析与章节切分（纯模块，不依赖 dsh-go 宿主）。
 *
 * 输入是 readPickedFile 返回的 Buffer 与文件名/MIME；输出是清洗后的纯文本。
 * 优先用本插件目录内的 npm 依赖（pdfjs-dist / mammoth / jszip / linkedom），
 * PDF 在独立 worker 线程内解析（带内存上限、总超时与密码检测），避免损坏/超大/带 JS 的 PDF 拖死引擎主线程。
 * 主解析失败时回退到 Python 的 pypdf / python-docx（限时 8 秒），应对特殊编码文档。
 * 扫描版 PDF 没有文本层，extractBook 会返回空串，由调用方提示用户。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { Worker } from 'node:worker_threads'

const MAX_TEXT = 300_000
const MAX_PAGES = 200
// 单本教材解析总超时与 worker 内存上限（手机 proot 环境不能放任无限解析）
const DEFAULT_TIMEOUT_MS = 20_000
const PDF_MAX_BYTES = 32 * 1024 * 1024
const PDF_WORKER_OLD_MB = 160
const PDF_MAX_TEXT_ITEMS = 300_000
// zip 解压后单文件上限（防 zip 炸弹）与压缩包展开总字节上限
const ZIP_ENTRY_MAX_BYTES = 8 * 1024 * 1024
const ZIP_TOTAL_MAX_BYTES = 32 * 1024 * 1024
// 与桥接一致的 PDF CMap / 标准字体目录候选（插件裁剪包不带 cmaps，桥接安装目录通常带全）
const PDF_ASSET_DIRS = [
  process.env.DSH_GO_PDFJS_ASSET_DIR,
  '/opt/dsh-go/dsh-go-bridge/node_modules/pdfjs-dist',
  fileURLToPath(new URL('./node_modules/pdfjs-dist/', import.meta.url)),
  fileURLToPath(new URL('../node_modules/pdfjs-dist/', import.meta.url)),
].filter(Boolean)
const PDF_MJS_PATH = fileURLToPath(new URL('./node_modules/pdfjs-dist/legacy/build/pdf.mjs', import.meta.url))

// 统一换行、去 NUL 与多余空白，保证后续正则和章节切分稳定。
const clean = (s) => String(s ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/\u0000/g, '')
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .trim()

const decodeEntities = (s) => String(s)
  .replace(/&nbsp;/gi, ' ')
  .replace(/&amp;/gi, '&')
  .replace(/&lt;/gi, '<')
  .replace(/&gt;/gi, '>')
  .replace(/&quot;/gi, '"')
  .replace(/&#39;|&apos;/gi, "'")
  .replace(/&#(\d+);/g, (_, n) => {
    const code = Number(n)
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
  })

// HTML 转文本：优先用 linkedom 解析 DOM，失败时退回正则；先剔除脚本与样式。
const stripTags = (html) => {
  let text = String(html ?? '')
  try {
    const { parseHTML } = globalThis.__linkedom || {}
    if (parseHTML) {
      const { document } = parseHTML('<!doctype html><html><body></body></html>')
      document.body.innerHTML = text
      for (const tag of document.querySelectorAll('script,style,noscript,svg,head')) tag.remove()
      text = document.body.textContent || ''
      // DOM 分支已经把标签转成 textContent，直接清洗，避免二次正则把正文里的「<a>」字面量吞掉
      return clean(text)
    }
  } catch { /* 退回正则 */ }
  return text
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'")
}

// 纯文本系格式：HTML 去标签，JSON 美化，其余原样清洗。
async function plain(name, raw, mediaType) {
  const n = String(name || '').toLowerCase()
  if (n.endsWith('.html') || n.endsWith('.htm') || /html/i.test(mediaType)) return clean(stripTags(raw))
  if (n.endsWith('.json') || /json/i.test(mediaType)) {
    try {
      const o = JSON.parse(raw)
      return clean(typeof o === 'string' ? o : JSON.stringify(o, null, 2))
    } catch { /* 非标准 JSON 按纯文本 */ }
  }
  return clean(raw)
}

async function findPdfAssetRoot() {
  for (const dir of PDF_ASSET_DIRS) {
    try {
      await readFile(join(dir, 'cmaps', 'UniGB-UCS2-H.bcmap'))
      return dir
    } catch { /* 继续找下一个候选 */ }
  }
  return ''
}

/**
 * PDF 在独立 worker 线程内提取文字层：
 * - resourceLimits 限制 V8 堆，超时直接 worker.terminate()，不会卡死宿主引擎；
 * - 禁掉网络 fetch、@napi-rs/canvas、eval 与外链自动抓取，只读纯文本层；
 * - 若本机存在桥接的 cmaps / standard_fonts 目录，通过 CMapReaderFactory 读取（兼容中文预定义 CMap）。
 */
async function pdf(buf, timeoutMs) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return ''
  if (buf.length > PDF_MAX_BYTES) throw new Error('pdf-too-large')
  const assetRoot = await findPdfAssetRoot()
  const pdfMjsPath = PDF_MJS_PATH
  return new Promise((resolve, reject) => {
    const workerCode = `
import { parentPort, workerData } from 'node:worker_threads'
import { readFile } from 'node:fs/promises'
import { registerHooks } from 'node:module'

try { registerHooks({ resolve(s, c, next) { if (s === '@napi-rs/canvas') throw new Error('canvas disabled'); return next(s, c) } }) } catch {}
globalThis.fetch = async () => { throw new Error('pdf network disabled') }
globalThis.DOMMatrix ??= class DOMMatrix {}
globalThis.ImageData ??= class ImageData {}
globalThis.Path2D ??= class Path2D {}

let loading
try {
  const { getDocument } = await import(${JSON.stringify(pdfMjsPath)})
  const assetRoot = workerData.assetRoot
  const readerFactory = assetRoot ? class {
    async fetch({ name }) {
      if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error('bad cmap')
      return { cMapData: new Uint8Array(await readFile(assetRoot + '/cmaps/' + name + '.bcmap')), isCompressed: true }
    }
  } : undefined
  const fontFactory = assetRoot ? class {
    async fetch({ filename }) {
      if (!/^[A-Za-z0-9_.-]+$/.test(filename)) throw new Error('bad font')
      return new Uint8Array(await readFile(assetRoot + '/standard_fonts/' + filename))
    }
  } : undefined
  loading = getDocument({
    data: new Uint8Array(workerData.buf),
    isEvalSupported: false,
    useSystemFonts: false,
    useWorkerFetch: false,
    enableXfa: false,
    verbosity: 0,
    disableAutoFetch: true,
    disableRange: true,
    stopAtErrors: false,
    ...(readerFactory ? { CMapReaderFactory: readerFactory } : {}),
    ...(fontFactory ? { StandardFontDataFactory: fontFactory } : {}),
  })
  loading.onPassword = () => { void loading.destroy() }
  const doc = await loading.promise
  const numPages = Math.min(doc.numPages, workerData.maxPages)
  const parts = []
  let itemCount = 0
  let totalChars = 0
  for (let i = 0; i < numPages; i++) {
    const page = await doc.getPage(i + 1)
    const content = await page.getTextContent()
    page.cleanup?.()
    let line = ''
    let lastY = null
    for (const item of content.items) {
      if (++itemCount > workerData.maxItems) break
      if (!item?.str) continue
      totalChars += item.str.length
      if (totalChars > workerData.maxChars) break
      const y = item.transform?.[5]
      if (lastY !== null && y !== null && Math.abs(y - lastY) > 3) line += '\\n'
      line += item.str + (item.hasEOL ? '\\n' : ' ')
      lastY = y
    }
    if (line.trim()) parts.push('\\n\\n## 第 ' + (i + 1) + ' 页\\n\\n' + line)
  }
  await doc.destroy().catch(() => {})
  loading = null
  parentPort.postMessage({ text: parts.join('\\n') })
} catch (err) {
  try { await loading?.destroy() } catch {}
  parentPort.postMessage({ error: String(err?.name || err?.message || 'pdf-error') })
}
`

    let worker
    let settled = false
    const finish = (err, text) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      if (worker) worker.terminate().catch(() => {})
      if (err) reject(err)
      else resolve(clean(text || ''))
    }
    const timer = setTimeout(() => finish(new Error('pdf-timeout')), timeoutMs)
    timer.unref?.()
    try {
      worker = new Worker(workerCode, {
        eval: true,
        workerData: { buf, assetRoot, maxPages: MAX_PAGES, maxItems: PDF_MAX_TEXT_ITEMS, maxChars: MAX_TEXT * 2 },
        resourceLimits: { maxOldGenerationSizeMb: PDF_WORKER_OLD_MB, maxYoungGenerationSizeMb: 16, stackSizeMb: 4 },
      })
    } catch (e) {
      finish(e)
      return
    }
    worker.stdout?.resume?.()
    worker.stderr?.resume?.()
    worker.on('message', (msg) => {
      if (msg?.error) finish(new Error(String(msg.error)))
      else finish(null, msg?.text || '')
    })
    worker.on('error', (err) => finish(err instanceof Error ? err : new Error('pdf-worker-error')))
    worker.on('exit', (code) => { if (!settled) finish(new Error(`pdf-worker-exit-${code}`)) })
  })
}

// 给 Promise 加超时包装（保证调用方尽快返回，后台异步收尾）
function withTimeout(promise, ms, code = 'parse-timeout') {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(code)), ms)
    timer.unref?.()
    Promise.resolve(promise).then(
      (v) => { clearTimeout(timer); resolve(v) },
      (e) => { clearTimeout(timer); reject(e) },
    )
  })
}

// Word (.docx) 用 mammoth 提取段落与表格的纯文本。
async function docx(buf) {
  const mod = await import('mammoth')
  return clean((mod.default || mod).extractRawText ? (await (mod.default || mod).extractRawText({ buffer: buf })).value : '')
}

const zipBudget = (zip) => {
  let total = 0
  return async (file) => {
    if (!file) return null
    const origSize = file._data?.uncompressedSize
    if (typeof origSize === 'number' && origSize > ZIP_ENTRY_MAX_BYTES) return null
    const out = await file.async('string')
    const size = Buffer.byteLength(out, 'utf8')
    total += size
    if (size > ZIP_ENTRY_MAX_BYTES || total > ZIP_TOTAL_MAX_BYTES) return null
    return out
  }
}

// PPT (.pptx) 本质是 zip，按 slide1..N 顺序拼接 <a:t> 文本节点，每页加标题。
async function pptx(buf) {
  const mod = await import('jszip')
  const zip = await (mod.default || mod).loadAsync(buf)
  const readEntry = zipBudget(zip)
  const slides = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
  const parts = []
  for (let i = 0; i < Math.min(slides.length, MAX_PAGES); i++) {
    const xml = await readEntry(zip.files[slides[i]])
    if (!xml) break
    const text = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)]
      .map((m) => decodeEntities(m[1]))
      .join(' ')
    if (text.trim()) parts.push(`\n\n## 第 ${i + 1} 页\n\n${clean(text)}`)
  }
  return clean(parts.join('\n'))
}

// EPUB 按 OPF manifest + spine 顺序读取 xhtml 章节，保留每章标题。
async function epub(buf) {
  const mod = await import('jszip')
  const zip = await (mod.default || mod).loadAsync(buf)
  const readEntry = zipBudget(zip)
  const containerXml = zip.files['META-INF/container.xml'] ? await readEntry(zip.files['META-INF/container.xml']) : null
  let opfPath = 'OEBPS/content.opf'
  if (containerXml) {
    opfPath = containerXml.match(/full-path=["']([^"']+)["']/i)?.[1] || opfPath
  }
  const dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const opf = zip.files[opfPath] ? await readEntry(zip.files[opfPath]) : ''
  // 允许 id 与 href 属性顺序任意（旧正则只认 id 在 href 前，会漏掉属性顺序相反的 EPUB 章节）
  const attrsOf = (tag) => Object.fromEntries([...tag.matchAll(/([\w:-]+)\s*=\s*["']([^"']+)["']/g)].map((m) => [m[1].toLowerCase(), decodeEntities(m[2])]))
  const map = new Map()
  for (const m of opf.matchAll(/<item\b[^>]*>/gi)) {
    const a = attrsOf(m[0])
    if (a.id && a.href) map.set(a.id, a.href)
  }
  const spine = []
  for (const m of opf.matchAll(/<itemref\b[^>]*>/gi)) {
    const idref = attrsOf(m[0]).idref
    if (idref && map.get(idref)) spine.push(map.get(idref))
  }
  let entries = spine.filter(Boolean)
  if (!entries.length) entries = Object.keys(zip.files).filter((p) => /\.(x?html|htm)$/i.test(p))
  const parts = []
  const normPath = (p) => {
    const segs = []
    for (const seg of p.split('/')) {
      if (!seg || seg === '.') continue
      if (seg === '..') segs.pop()
      else segs.push(seg)
    }
    return segs.join('/')
  }
  for (const href of entries.slice(0, MAX_PAGES)) {
    const cleanHref = href.split('#')[0]
    let decoded = cleanHref
    try { decoded = decodeURIComponent(cleanHref) } catch { /* 非百分号编码路径原样 */ }
    const path = normPath(`${dir}${decoded}`)
    const f = zip.files[path] || zip.files[normPath(cleanHref)]
    if (!f) continue
    const xml = await readEntry(f)
    if (!xml) continue
    const title = xml.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1]
    const text = clean(stripTags(xml))
    if (text) parts.push(title ? `\n\n## ${clean(stripTags(title))}\n\n${text}` : `\n\n${text}`)
  }
  return clean(parts.join('\n'))
}

// 兜底解析：把字节写入临时文件，调用 python3 的 docx/pypdf 提取文本，限时强杀并清理子进程与临时目录。
async function pythonFallback(buf, name) {
  if (!Buffer.isBuffer(buf) || !buf.length || buf.length > PDF_MAX_BYTES) return ''
  const dir = await mkdtemp(join(tmpdir(), 'dsh-book-'))
  const safeName = String(name || 'book.pdf').replace(/[^\w.\-]/g, '_').slice(0, 80) || 'book.pdf'
  const isDocx = safeName.toLowerCase().endsWith('.docx')
  const file = join(dir, safeName)
  let child
  try {
    await writeFile(file, buf, { mode: 0o600 })
    const code = `
import sys
p = sys.argv[1]
out = []
if sys.argv[2] == 'docx':
    import docx
    d = docx.Document(p)
    for para in d.paragraphs:
        if para.text.strip(): out.append(para.text)
    for table in d.tables:
        for row in table.rows:
            out.append(' | '.join(c.text.strip() for c in row.cells))
else:
    import pypdf
    r = pypdf.PdfReader(p)
    for i, page in enumerate(r.pages[:${MAX_PAGES}]):
        t = page.extract_text() or ''
        if t.strip(): out.append('\\n\\n## 第 %d 页\\n\\n%s' % (i + 1, t))
sys.stdout.write('\\n'.join(out)[:${MAX_TEXT}])
`
    return await new Promise((resolve) => {
      child = spawn('python3', ['-c', code, file, isDocx ? 'docx' : 'pdf'], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      let settled = false
      const finish = (val) => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        if (child && child.exitCode === null) {
          try { child.kill('SIGKILL') } catch {}
        }
        resolve(val)
      }
      const timer = setTimeout(() => finish(''), 8000)
      timer.unref?.()
      child.stdout.on('data', (c) => {
        if (out.length < MAX_TEXT) out += c.toString('utf8')
      })
      child.stderr.resume()
      child.on('error', () => finish(''))
      child.on('close', (code) => finish(code === 0 ? clean(out) : ''))
    })
  } catch {
    return ''
  } finally {
    if (child && child.exitCode === null) { try { child.kill('SIGKILL') } catch {} }
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

/** 统一入口：按扩展名与 MIME 选择解析器，返回清洗后的纯文本（上限 MAX_TEXT）。 */
export async function extractBook(name, buf, mediaType, opts = {}) {
  const timeoutMs = Number.isFinite(opts?.timeoutMs) && opts.timeoutMs >= 500 ? opts.timeoutMs : DEFAULT_TIMEOUT_MS
  const n = String(name || '').toLowerCase()
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '')
  let text = ''
  const isPdf = n.endsWith('.pdf') || /\/pdf/i.test(mediaType || '')
  const isDocx = n.endsWith('.docx') || /wordprocessingml/i.test(mediaType || '')
  if (/\.(pdf|docx|pptx|epub)$/i.test(n) || /pdf|wordprocessingml|presentationml|epub/i.test(mediaType || '')) {
    try {
      if (isPdf) text = await pdf(buf, timeoutMs)
      else if (isDocx) text = await withTimeout(docx(buf), timeoutMs)
      else if (n.endsWith('.pptx') || /presentationml/i.test(mediaType || '')) text = await withTimeout(pptx(buf), timeoutMs)
      else if (n.endsWith('.epub') || /epub/i.test(mediaType || '')) text = await withTimeout(epub(buf), timeoutMs)
    } catch { text = '' }
    // 主解析失败或为空时回退 pythonFallback（外层限制 timeoutMs，python 内部进程最多 8 秒强杀）
    if (!text) text = await withTimeout(pythonFallback(buf, name), timeoutMs)
  } else {
    try { globalThis.__linkedom = await import('linkedom') } catch { /* 退回正则 */ }
    text = await plain(name, raw, mediaType)
  }
  return clean(text).slice(0, MAX_TEXT)
}

/**
 * 按标题切章：识别 Markdown #/##/###、中文「第 X 章/节/篇/部分/讲」、英文 Chapter/Section N。
 * 过短碎片并入上一章（避免目录被切成许多空章），最多返回 opts.maxChapters 章（超出部分并入最后一章，不静默丢内容）。
 * 调用方负责把每章正文分片写入私有存储，本函数只返回 { title, text }[]。
 */
export function splitChapters(text, opts = {}) {
  const maxChapters = Number.isInteger(opts?.maxChapters) && opts.maxChapters > 0 ? opts.maxChapters : 120
  const cleaned = clean(text)
  const lines = cleaned.split('\n')
  const chapters = []
  let current = { title: '开篇', text: '' }
  const heading = /^\s*(?:#{1,3}\s+|(?:第[一二三四五六七八九十百千万零两\d]+[章节篇部分讲]|Chapter\s+\d+|Section\s+\d+)[:：.\s、—\-])/i
  for (const line of lines) {
    const s = line.replace(/^\s*#{1,3}\s*/, '').trim()
    if (heading.test(line) && s && s.length <= 80) {
      if (current.text.trim()) chapters.push(current)
      current = { title: s.slice(0, 80), text: `${s}\n` }
    } else current.text += `${line}\n`
  }
  if (current.text.trim()) chapters.push(current)
  const merged = []
  for (const c of chapters) {
    if (merged.length >= maxChapters) {
      merged[merged.length - 1].text = `${merged[merged.length - 1].text}\n${clean(c.text)}`.slice(0, MAX_TEXT)
      continue
    }
    const body = clean(c.text)
    if (body.length < 60 && merged.length) merged[merged.length - 1].text = clean(`${merged[merged.length - 1].text}\n${body}`)
    else merged.push({ title: c.title, text: body.slice(0, MAX_TEXT) })
  }
  return merged.length ? merged : [{ title: '全文', text: cleaned.slice(0, MAX_TEXT) }]
}
