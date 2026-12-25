/**
 * 教材解析与章节切分（纯模块，不依赖 dsh-go 宿主）。
 *
 * 输入是 readPickedFile 返回的 Buffer 与文件名/MIME；输出是清洗后的纯文本。
 * 优先用本插件目录内的 npm 依赖（pdfjs-dist / mammoth / jszip / linkedom），
 * 失败时回退到 Python 的 pypdf / python-docx，应对加密或特殊编码文档。
 * 扫描版 PDF 没有文本层，extractBook 会返回空串，由调用方提示用户。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const MAX_TEXT = 300_000
const MAX_PAGES = 200

// 统一换行、去 NUL 与多余空白，保证后续正则和章节切分稳定。
const clean = (s) => String(s ?? '')
  .replace(/\r\n?/g, '\n')
  .replace(/\u0000/g, '')
  .replace(/[ \t]+/g, ' ')
  .replace(/\n{3,}/g, '\n\n')
  .trim()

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
    }
  } catch { /* 退回正则 */ }
  return text
    .replace(/<(script|style|noscript|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(p|div|h[1-6]|li|tr|section|article|blockquote)>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&').replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>').replace(/&quot;/gi, '"').replace(/&#39;/gi, "'")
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

// PDF 逐页按文本坐标拼行，并插入「## 第 N 页」标记，便于定位与引用页码。
// 只取前 MAX_PAGES 页；屏蔽 pdfjs 缺失 canvas 时的渲染警告（本插件只提取文本）。
async function pdf(buf) {
  const warn = console.warn
  const log = console.log
  console.warn = () => {}
  console.log = () => {}
  let doc
  try {
    globalThis.DOMMatrix ??= class DOMMatrix {}
    globalThis.ImageData ??= class ImageData {}
    globalThis.Path2D ??= class Path2D {}
    const { getDocument } = await import('pdfjs-dist/legacy/build/pdf.mjs')
    doc = await getDocument({ data: new Uint8Array(buf), useSystemFonts: true, isEvalSupported: false }).promise
    const parts = []
    for (let i = 0; i < Math.min(doc.numPages, MAX_PAGES); i++) {
      const page = await doc.getPage(i + 1)
      const content = await page.getTextContent()
      let line = ''
      let lastY = null
      for (const item of content.items) {
        if (!item?.str) continue
        const y = item.transform?.[5]
        if (lastY !== null && y !== null && Math.abs(y - lastY) > 3) line += '\n'
        line += item.str + (item.hasEOL ? '\n' : ' ')
        lastY = y
      }
      if (line.trim()) parts.push(`\n\n## 第 ${i + 1} 页\n\n${clean(line)}`)
    }
    await doc.destroy()
    return clean(parts.join('\n'))
  } finally { console.warn = warn; console.log = log }
}

// Word (.docx) 用 mammoth 提取段落与表格的纯文本。
async function docx(buf) {
  const mod = await import('mammoth')
  return clean((mod.default || mod).extractRawText ? (await (mod.default || mod).extractRawText({ buffer: buf })).value : '')
}

// PPT (.pptx) 本质是 zip，按 slide1..N 顺序拼接 <a:t> 文本节点，每页加标题。
async function pptx(buf) {
  const mod = await import('jszip')
  const zip = await (mod.default || mod).loadAsync(buf)
  const slides = Object.keys(zip.files)
    .filter((p) => /^ppt\/slides\/slide\d+\.xml$/i.test(p))
    .sort((a, b) => Number(a.match(/\d+/)[0]) - Number(b.match(/\d+/)[0]))
  const parts = []
  for (let i = 0; i < Math.min(slides.length, MAX_PAGES); i++) {
    const xml = await zip.files[slides[i]].async('string')
    const text = [...xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/gi)]
      .map((m) => m[1].replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"'))
      .join(' ')
    if (text.trim()) parts.push(`\n\n## 第 ${i + 1} 页\n\n${clean(text)}`)
  }
  return clean(parts.join('\n'))
}

// EPUB 按 OPF manifest + spine 顺序读取 xhtml 章节，保留每章标题。
async function epub(buf) {
  const mod = await import('jszip')
  const zip = await (mod.default || mod).loadAsync(buf)
  const container = zip.files['META-INF/container.xml']
  let opfPath = 'OEBPS/content.opf'
  if (container) {
    const xml = await container.async('string')
    opfPath = xml.match(/full-path=["']([^"']+)["']/i)?.[1] || opfPath
  }
  const dir = opfPath.includes('/') ? opfPath.slice(0, opfPath.lastIndexOf('/') + 1) : ''
  const opf = zip.files[opfPath] ? await zip.files[opfPath].async('string') : ''
  const map = new Map([...opf.matchAll(/<item\b[^>]*\bid=["']([^"']+)["'][^>]*\bhref=["']([^"']+)["']/gi)]
    .map((m) => [m[1], m[2]]))
  const spine = [...opf.matchAll(/<itemref\b[^>]*\bidref=["']([^"']+)["']/gi)].map((m) => map.get(m[1]))
  let entries = spine.filter(Boolean)
  if (!entries.length) entries = Object.keys(zip.files).filter((p) => /\.(x?html|htm)$/i.test(p))
  const parts = []
  for (const href of entries.slice(0, MAX_PAGES)) {
    const path = `${dir}${decodeURIComponent(href.split('#')[0])}`
    const f = zip.files[path]
    if (!f) continue
    const xml = await f.async('string')
    const title = xml.match(/<h[1-3][^>]*>([\s\S]*?)<\/h[1-3]>/i)?.[1]
    const text = clean(stripTags(xml))
    if (text) parts.push(title ? `\n\n## ${clean(stripTags(title))}\n\n${text}` : `\n\n${text}`)
  }
  return clean(parts.join('\n'))
}

// 兜底解析：把字节写入临时文件，调用 python3 的 docx/pypdf 提取文本，用完即删。
async function pythonFallback(buf, name) {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-book-'))
  const file = join(dir, name.replace(/[^\w.\-]/g, '_') || 'book.pdf')
  try {
    await writeFile(file, buf)
    const code = `
import sys
p = sys.argv[1]
out = []
if p.lower().endswith('.docx'):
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
sys.stdout.write('\\n'.join(out))
`
    return await new Promise((resolve) => {
      const child = spawn('python3', ['-c', code, file], { stdio: ['ignore', 'pipe', 'pipe'] })
      let out = ''
      child.stdout.on('data', (c) => { out += c })
      child.stderr.resume()
      child.on('error', () => resolve(''))
      child.on('close', (code) => resolve(code === 0 ? clean(out) : ''))
    })
  } finally { await rm(dir, { recursive: true, force: true }) }
}

/** 统一入口：按扩展名与 MIME 选择解析器，返回清洗后的纯文本（上限 MAX_TEXT）。 */
export async function extractBook(name, buf, mediaType) {
  const n = String(name || '').toLowerCase()
  const raw = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '')
  let text = ''
  if (/\.(pdf|docx|pptx|epub)$/i.test(n) || /pdf|wordprocessingml|presentationml|epub/i.test(mediaType)) {
    try {
      if (n.endsWith('.pdf') || /\/pdf/i.test(mediaType)) text = await pdf(buf)
      else if (n.endsWith('.docx') || /wordprocessingml/i.test(mediaType)) text = await docx(buf)
      else if (n.endsWith('.pptx') || /presentationml/i.test(mediaType)) text = await pptx(buf)
      else if (n.endsWith('.epub') || /epub/i.test(mediaType)) text = await epub(buf)
    } catch { text = '' }
    if (!text) text = await pythonFallback(buf, name)
  } else {
    try { globalThis.__linkedom = await import('linkedom') } catch { /* 退回正则 */ }
    text = await plain(name, raw, mediaType)
  }
  return clean(text).slice(0, MAX_TEXT)
}

/**
 * 按标题切章：识别 Markdown #/##/###、中文「第 X 章/节/篇/部分」、英文 Chapter/Section N。
 * 过短碎片并入上一章（避免目录被切成许多空章），最多返回 MAX_CHAPTERS 章。
 * 调用方负责把每章正文分片写入私有存储，本函数只返回 { title, text }[]。
 */
export function splitChapters(text) {
  const lines = clean(text).split('\n')
  const chapters = []
  let current = { title: '开篇', text: '' }
  const heading = /^\s*(?:#{1,3}\s+|(?:第[一二三四五六七八九十百零\d]+[章节篇部分]|Chapter\s+\d+|Section\s+\d+)[:：.\s、])/i
  for (const line of lines) {
    const s = line.replace(/^#{1,3}\s*/, '').trim()
    if (heading.test(line) && s && s.length <= 80) {
      if (current.text.trim()) chapters.push(current)
      current = { title: s.slice(0, 80), text: `${line}\n` }
    } else current.text += `${line}\n`
  }
  if (current.text.trim()) chapters.push(current)
  const merged = []
  for (const c of chapters) {
    const body = clean(c.text)
    if (body.length < 60 && merged.length) merged[merged.length - 1].text += `\n${body}`
    else merged.push({ title: c.title, text: body.slice(0, MAX_TEXT) })
  }
  return merged.length ? merged : [{ title: '全文', text: clean(text).slice(0, MAX_TEXT) }]
}
