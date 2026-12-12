'use strict'

const PDFDocument = require('pdfkit')
const {
  Document: DocxDocument,
  Packer,
  Paragraph,
  TextRun,
  HeadingLevel,
  BorderStyle,
} = require('docx')
const { yXmlFragmentToProsemirrorJSON } = require('y-prosemirror')

const docManager = require('../realtime/docManager')
const { requireDocument } = require('./docs.service')
const { ApiError } = require('../utils/ApiError')

const FORMATS = {
  html: { extension: 'html', contentType: 'text/html; charset=utf-8' },
  txt: { extension: 'txt', contentType: 'text/plain; charset=utf-8' },
  md: { extension: 'md', contentType: 'text/markdown; charset=utf-8' },
  pdf: { extension: 'pdf', contentType: 'application/pdf' },
  docx: {
    extension: 'docx',
    contentType:
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  },
}

function normalizeFormat(value) {
  const format = typeof value === 'string' ? value.trim().toLowerCase() : ''
  // Accept the frontend's old spellings as well as the canonical short forms.
  if (format === 'markdown') return 'md'
  if (format === 'word' || format === 'doc') return 'docx'
  return format
}

function slugify(value) {
  return (
    String(value)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 80) || 'document'
  )
}

/* ------------------------------------------------------------------------- */
/* Shared helpers                                                            */
/* ------------------------------------------------------------------------- */

function textContent(node) {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return '\n'
  if (Array.isArray(node.content)) return node.content.map(textContent).join('')
  return ''
}

function normalizeLevel(value) {
  const level = Number(value)
  return Number.isInteger(level) && level >= 1 && level <= 6 ? level : 1
}

/* ------------------------------------------------------------------------- */
/* HTML                                                                      */
/* ------------------------------------------------------------------------- */

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const HTML_MARKS = {
  code: ['<code>', '</code>'],
  bold: ['<strong>', '</strong>'],
  italic: ['<em>', '</em>'],
  strike: ['<s>', '</s>'],
}

function inlineToHtml(node) {
  if (node.type === 'text') {
    let output = escapeHtml(node.text ?? '')
    const marks = new Set((node.marks ?? []).map((mark) => mark.type))

    for (const name of ['code', 'bold', 'italic', 'strike']) {
      if (marks.has(name)) {
        const [open, close] = HTML_MARKS[name]
        output = `${open}${output}${close}`
      }
    }
    return output
  }

  if (node.type === 'hardBreak') return '<br>'

  if (Array.isArray(node.content)) {
    return node.content.map(inlineToHtml).join('')
  }

  return ''
}

function blockToHtml(node) {
  switch (node.type) {
    case 'paragraph':
      return `<p>${inlineToHtml({ type: 'paragraph', content: node.content ?? [] })}</p>`
    case 'heading': {
      const level = normalizeLevel(node.attrs?.level)
      return `<h${level}>${inlineToHtml({ type: 'paragraph', content: node.content ?? [] })}</h${level}>`
    }
    case 'blockquote':
      return `<blockquote>${blocksToHtml(node.content)}</blockquote>`
    case 'bulletList':
      return `<ul>${blocksToHtml(node.content)}</ul>`
    case 'orderedList': {
      const start = Number(node.attrs?.start)
      const attr = Number.isInteger(start) && start !== 1 ? ` start="${start}"` : ''
      return `<ol${attr}>${blocksToHtml(node.content)}</ol>`
    }
    case 'listItem':
      return `<li>${blocksToHtml(node.content)}</li>`
    case 'codeBlock': {
      const language = node.attrs?.language ? String(node.attrs.language) : ''
      const className = language ? ` class="language-${escapeHtml(language)}"` : ''
      return `<pre><code${className}>${escapeHtml(textContent(node).replace(/\n$/, ''))}</code></pre>`
    }
    case 'horizontalRule':
      return '<hr>'
    case 'hardBreak':
      return '<br>'
    default:
      return Array.isArray(node.content) ? blocksToHtml(node.content) : ''
  }
}

function blocksToHtml(content) {
  return (content ?? []).map(blockToHtml).join('')
}

function htmlDocument(title, body) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${escapeHtml(title)}</title>
  <style>
    body { margin: 0; background: #f8fafc; color: #0f172a; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; line-height: 1.65; }
    article { max-width: 760px; margin: 0 auto; padding: 48px 24px; background: #fff; }
    .document-title { margin: 0 0 1.25rem; font-size: 2rem; line-height: 1.2; }
    h1, h2, h3, h4, h5, h6 { line-height: 1.25; }
    pre { overflow-x: auto; padding: 1rem; border-radius: 8px; background: #0f172a; color: #e2e8f0; }
    code { font-family: ui-monospace, SFMono-Regular, Consolas, monospace; }
    blockquote { margin-left: 0; padding-left: 1rem; border-left: 4px solid #cbd5e1; color: #475569; }
    hr { border: 0; border-top: 1px solid #e2e8f0; }
  </style>
</head>
<body>
  <article>
    <h1 class="document-title">${escapeHtml(title)}</h1>
${body}
  </article>
</body>
</html>
`
}

/* ------------------------------------------------------------------------- */
/* Markdown                                                                  */
/* ------------------------------------------------------------------------- */

function escapeMarkdown(value) {
  return String(value).replace(/([\\`*_{}[\]<>~])/g, '\\$1')
}

function codeSpan(value) {
  const text = String(value)
  const runs = text.match(/`+/g) ?? []
  const longest = runs.reduce((max, run) => Math.max(max, run.length), 0)
  const fence = '`'.repeat(Math.max(1, longest + 1))
  const padded = text.startsWith('`') || text.endsWith('`') || text.includes('``')
  return padded ? `${fence} ${text} ${fence}` : `${fence}${text}${fence}`
}

function inlineToMarkdown(node) {
  if (node.type === 'text') {
    const marks = new Set((node.marks ?? []).map((mark) => mark.type))
    let output = marks.has('code')
      ? codeSpan(node.text ?? '')
      : escapeMarkdown(node.text ?? '')

    if (marks.has('bold')) output = `**${output}**`
    if (marks.has('italic')) output = `*${output}*`
    if (marks.has('strike')) output = `~~${output}~~`
    return output
  }

  if (node.type === 'hardBreak') return '\\\n'

  if (Array.isArray(node.content)) {
    return node.content.map(inlineToMarkdown).join('')
  }

  return ''
}

function inlineNodesToMarkdown(content) {
  return (content ?? []).map(inlineToMarkdown).join('')
}

function listItemToMarkdown(item, depth, marker) {
  const indent = '  '.repeat(depth)
  const [first, ...rest] = item.content ?? []

  let firstText = ''
  if (first) {
    firstText =
      first.type === 'paragraph' || first.type === 'heading'
        ? inlineNodesToMarkdown(first.content)
        : blockToMarkdown(first, depth).trim()
  }

  const lines = [`${indent}${marker}${firstText}`]
  for (const child of rest) {
    const childMarkdown = blockToMarkdown(child, depth + 1)
    if (childMarkdown) lines.push(childMarkdown)
  }
  return lines.join('\n')
}

function blockToMarkdown(node, depth = 0) {
  switch (node.type) {
    case 'paragraph':
      return inlineNodesToMarkdown(node.content)
    case 'heading': {
      const level = normalizeLevel(node.attrs?.level)
      return `${'#'.repeat(level)} ${inlineNodesToMarkdown(node.content)}`
    }
    case 'blockquote': {
      const inner = blocksToMarkdown(node.content, depth)
      return inner
        .split('\n')
        .map((line) => (line ? `> ${line}` : '>'))
        .join('\n')
    }
    case 'bulletList':
      return (node.content ?? [])
        .map((item) => listItemToMarkdown(item, depth, '- '))
        .join('\n')
    case 'orderedList': {
      const start = Number(node.attrs?.start) || 1
      return (node.content ?? [])
        .map((item, index) => listItemToMarkdown(item, depth, `${start + index}. `))
        .join('\n')
    }
    case 'listItem':
      return listItemToMarkdown(node, depth, '- ')
    case 'codeBlock': {
      const text = textContent(node).replace(/\n$/, '')
      const language = node.attrs?.language ? String(node.attrs.language) : ''
      const runs = text.match(/`{3,}/g) ?? []
      const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)))
      return `${fence}${language}\n${text}\n${fence}`
    }
    case 'horizontalRule':
      return '---'
    case 'hardBreak':
      return '\\\n'
    default:
      return Array.isArray(node.content) ? blocksToMarkdown(node.content, depth) : ''
  }
}

function blocksToMarkdown(content, depth = 0) {
  return (content ?? [])
    .map((node) => blockToMarkdown(node, depth))
    .filter((part) => part !== '')
    .join('\n\n')
}

/* ------------------------------------------------------------------------- */
/* Plain text                                                                */
/* ------------------------------------------------------------------------- */

function inlineToText(node) {
  if (node.type === 'text') return node.text ?? ''
  if (node.type === 'hardBreak') return '\n'
  if (Array.isArray(node.content)) return node.content.map(inlineToText).join('')
  return ''
}

function listItemToText(item, depth, marker) {
  const indent = '  '.repeat(depth)
  const [first, ...rest] = item.content ?? []

  let firstText = ''
  if (first) {
    firstText =
      first.type === 'paragraph' || first.type === 'heading'
        ? inlineToText(first)
        : blockToText(first, depth).trim()
  }

  const lines = [`${indent}${marker}${firstText}`]
  for (const child of rest) {
    const childText = blockToText(child, depth + 1)
    if (childText) lines.push(childText)
  }
  return lines.join('\n')
}

function blockToText(node, depth = 0) {
  switch (node.type) {
    case 'paragraph':
    case 'heading':
    case 'text':
      return inlineToText(node)
    case 'blockquote':
      return blocksToText(node.content, depth)
    case 'bulletList':
      return (node.content ?? [])
        .map((item) => listItemToText(item, depth, '• '))
        .join('\n')
    case 'orderedList': {
      const start = Number(node.attrs?.start) || 1
      return (node.content ?? [])
        .map((item, index) => listItemToText(item, depth, `${start + index}. `))
        .join('\n')
    }
    case 'listItem':
      return listItemToText(node, depth, '• ')
    case 'codeBlock':
      return textContent(node).replace(/\n$/, '')
    case 'horizontalRule':
      return '--------------------'
    case 'hardBreak':
      return '\n'
    default:
      return Array.isArray(node.content) ? blocksToText(node.content, depth) : ''
  }
}

function blocksToText(content, depth = 0) {
  return (content ?? [])
    .map((node) => blockToText(node, depth))
    .filter((part) => part !== '')
    .join('\n\n')
}

/* ------------------------------------------------------------------------- */
/* PDF                                                                       */
/* ------------------------------------------------------------------------- */

/** Flattens inline ProseMirror nodes into styled text runs. */
function flattenInlineRuns(nodes, runs = []) {
  for (const node of nodes ?? []) {
    if (node.type === 'text') {
      runs.push({
        text: node.text ?? '',
        marks: new Set((node.marks ?? []).map((mark) => mark.type)),
      })
    } else if (node.type === 'hardBreak') {
      runs.push({ text: '\n', marks: new Set() })
    } else if (Array.isArray(node.content)) {
      flattenInlineRuns(node.content, runs)
    }
  }
  return runs
}

function pdfFontFor(marks) {
  const code = marks.has('code')
  const bold = marks.has('bold')
  const italic = marks.has('italic')

  if (code) return bold ? 'Courier-Bold' : 'Courier'
  if (bold && italic) return 'Helvetica-BoldOblique'
  if (bold) return 'Helvetica-Bold'
  if (italic) return 'Helvetica-Oblique'
  return 'Helvetica'
}

function renderPdfInline(doc, nodes, options = {}) {
  const runs = flattenInlineRuns(nodes).filter((run) => run.text.length > 0)

  if (runs.length === 0) {
    doc.text('', options)
    return
  }

  runs.forEach((run, index) => {
    doc.font(pdfFontFor(run.marks)).fillColor('#111827')
    doc.text(run.text, {
      ...options,
      continued: index < runs.length - 1,
    })
  })
}

function renderPdfList(doc, node, depth) {
  const ordered = node.type === 'orderedList'
  const start = Number(node.attrs?.start) || 1
  const left = doc.page.margins.left + depth * 16
  const width = doc.page.width - left - doc.page.margins.right

  ;(node.content ?? []).forEach((item, index) => {
    const marker = ordered ? `${start + index}.` : '•'
    const [first, ...rest] = item.content ?? []

    doc.font('Helvetica').fontSize(11).fillColor('#111827')

    if (first && (first.type === 'paragraph' || first.type === 'heading')) {
      doc.text(`${marker} ${textContent(first)}`, left, doc.y, { width })
    } else {
      doc.text(marker, left, doc.y, { width })
    }

    for (const child of rest) {
      renderPdfBlock(doc, child, depth + 1)
    }
  })

  doc.x = doc.page.margins.left
  doc.moveDown(0.5)
}

function renderPdfBlock(doc, node, depth = 0) {
  const left = doc.page.margins.left
  const width = doc.page.width - left - doc.page.margins.right

  switch (node.type) {
    case 'paragraph':
      doc.fontSize(11)
      renderPdfInline(doc, node.content, { width })
      doc.moveDown(0.5)
      return
    case 'heading': {
      const level = normalizeLevel(node.attrs?.level)
      const size = { 1: 22, 2: 18, 3: 15, 4: 13, 5: 12, 6: 11 }[level]
      doc.font('Helvetica-Bold').fontSize(size).fillColor('#0f172a')
      doc.text(textContent(node), { width })
      doc.moveDown(level <= 2 ? 0.6 : 0.4)
      return
    }
    case 'blockquote': {
      const boxX = left + 8
      const boxWidth = width - 8
      doc.font('Helvetica-Oblique').fontSize(11).fillColor('#475569')
      doc.text(textContent(node), boxX, doc.y, { width: boxWidth })
      doc.x = left
      doc.moveDown(0.6)
      return
    }
    case 'bulletList':
    case 'orderedList':
      renderPdfList(doc, node, depth)
      return
    case 'listItem':
      renderPdfList(
        doc,
        { type: 'bulletList', content: [node] },
        depth,
      )
      return
    case 'codeBlock': {
      const text = textContent(node).replace(/\n$/, '')
      const padding = 8
      doc.font('Courier').fontSize(9)
      const height = Math.max(
        18,
        doc.heightOfString(text || ' ', { width: width - padding * 2 }) + padding * 2,
      )
      const top = doc.y

      doc.save()
      doc.rect(left, top, width, height).fill('#f1f5f9')
      doc.restore()

      doc.fillColor('#0f172a').text(text, left + padding, top + padding, {
        width: width - padding * 2,
      })
      doc.x = left
      doc.y = top + height
      doc.moveDown(0.75)
      return
    }
    case 'horizontalRule': {
      const y = doc.y + 6
      doc
        .save()
        .moveTo(left, y)
        .lineTo(doc.page.width - doc.page.margins.right, y)
        .strokeColor('#cbd5e1')
        .stroke()
        .restore()
      doc.y = y
      doc.moveDown(1)
      return
    }
    case 'hardBreak':
      doc.moveDown(0.5)
      return
    case 'text':
      doc.fontSize(11)
      renderPdfInline(doc, [node], { width })
      return
    default:
      for (const child of node.content ?? []) renderPdfBlock(doc, child, depth)
  }
}

function renderPdf(title, content) {
  return new Promise((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'A4',
      margins: { top: 56, bottom: 56, left: 56, right: 56 },
      info: { Title: title },
    })

    const chunks = []
    doc.on('data', (chunk) => chunks.push(chunk))
    doc.on('end', () => resolve(Buffer.concat(chunks)))
    doc.on('error', reject)

    doc.font('Helvetica-Bold').fontSize(26).fillColor('#0f172a')
    doc.text(title)
    doc.moveDown(0.9)

    for (const block of content) renderPdfBlock(doc, block)

    doc.end()
  })
}

/* ------------------------------------------------------------------------- */
/* Word (.docx)                                                              */
/* ------------------------------------------------------------------------- */

const DOCX_HEADINGS = {
  1: HeadingLevel.HEADING_1,
  2: HeadingLevel.HEADING_2,
  3: HeadingLevel.HEADING_3,
  4: HeadingLevel.HEADING_4,
  5: HeadingLevel.HEADING_5,
  6: HeadingLevel.HEADING_6,
}

function docxInlineRuns(nodes) {
  const runs = []

  for (const run of flattenInlineRuns(nodes).filter((item) => item.text.length > 0)) {
    const options = {
      bold: run.marks.has('bold'),
      italics: run.marks.has('italic'),
      strike: run.marks.has('strike'),
    }
    if (run.marks.has('code')) options.font = 'Courier New'

    const lines = run.text.split('\n')
    lines.forEach((line, index) => {
      if (index > 0) runs.push(new TextRun({ break: 1 }))
      if (line.length > 0) runs.push(new TextRun({ text: line, ...options }))
    })
  }

  return runs
}

function docxList(node, depth) {
  const paragraphs = []
  const ordered = node.type === 'orderedList'
  const start = Number(node.attrs?.start) || 1

  ;(node.content ?? []).forEach((item, index) => {
    const marker = ordered ? `${start + index}. ` : '• '
    const [first, ...rest] = item.content ?? []

    paragraphs.push(
      new Paragraph({
        children: [
          new TextRun(marker),
          ...(first ? docxInlineRuns(first.content) : []),
        ],
        indent: { left: 360 * (depth + 1) },
        spacing: { after: 60 },
      }),
    )

    for (const child of rest) {
      if (child.type === 'bulletList' || child.type === 'orderedList') {
        paragraphs.push(...docxList(child, depth + 1))
      } else {
        paragraphs.push(...docxBlocks([child], depth + 1))
      }
    }
  })

  return paragraphs
}

function docxBlocks(nodes, depth = 0) {
  const paragraphs = []

  for (const node of nodes ?? []) {
    switch (node.type) {
      case 'paragraph':
        paragraphs.push(
          new Paragraph({
            children: docxInlineRuns(node.content),
            spacing: { after: 120 },
          }),
        )
        break
      case 'heading': {
        const level = normalizeLevel(node.attrs?.level)
        paragraphs.push(
          new Paragraph({
            heading: DOCX_HEADINGS[level],
            children: docxInlineRuns(node.content),
          }),
        )
        break
      }
      case 'blockquote':
        paragraphs.push(
          new Paragraph({
            children: docxInlineRuns(node.content),
            indent: { left: 360 },
            border: {
              left: {
                style: BorderStyle.SINGLE,
                size: 12,
                color: 'CBD5E1',
                space: 12,
              },
            },
            spacing: { after: 160 },
          }),
        )
        break
      case 'bulletList':
      case 'orderedList':
        paragraphs.push(...docxList(node, depth))
        break
      case 'listItem':
        paragraphs.push(...docxList({ type: 'bulletList', content: [node] }, depth))
        break
      case 'codeBlock':
        paragraphs.push(
          new Paragraph({
            children: [
              new TextRun({
                text: textContent(node).replace(/\n$/, ''),
                font: 'Courier New',
                size: 18,
              }),
            ],
            shading: { fill: 'F1F5F9' },
            spacing: { after: 160 },
          }),
        )
        break
      case 'horizontalRule':
        paragraphs.push(
          new Paragraph({
            border: {
              bottom: {
                style: BorderStyle.SINGLE,
                size: 6,
                color: 'CBD5E1',
                space: 1,
              },
            },
            spacing: { after: 160 },
          }),
        )
        break
      case 'hardBreak':
        paragraphs.push(new Paragraph(''))
        break
      case 'text':
        paragraphs.push(
          new Paragraph({
            children: docxInlineRuns([node]),
            spacing: { after: 120 },
          }),
        )
        break
      default:
        paragraphs.push(...docxBlocks(node.content, depth))
    }
  }

  return paragraphs
}

async function renderDocx(title, content) {
  const doc = new DocxDocument({
    creator: 'Quill',
    title,
    sections: [
      {
        properties: {},
        children: [
          new Paragraph({
            heading: HeadingLevel.TITLE,
            children: [new TextRun(title)],
          }),
          ...docxBlocks(content),
        ],
      },
    ],
  })

  return Packer.toBuffer(doc)
}

/* ------------------------------------------------------------------------- */
/* Service                                                                   */
/* ------------------------------------------------------------------------- */

/**
 * Produces a downloadable representation of the current document.
 *
 * The live Y.Doc is used when the document is open so the export includes
 * edits that have not been flushed yet; otherwise it is loaded from
 * snapshot + update log and scheduled for eviction again.
 *
 * @param {string} userId
 * @param {string} docId
 * @param {unknown} requestedFormat
 * @returns {Promise<{ filename: string, contentType: string,
 *                     content: string | Buffer }>}
 */
async function exportDocument(userId, docId, requestedFormat) {
  const format = normalizeFormat(requestedFormat)
  const spec = FORMATS[format]

  if (!spec) {
    throw ApiError.unprocessable(
      'Unsupported export format. Use html, txt, md, pdf or docx.',
      [{ path: 'format', message: 'Format must be html, txt, md, pdf or docx.' }],
    )
  }

  const { doc } = await requireDocument(docId, userId)
  const entry = await docManager.getEntry(doc._id)
  docManager.touch(entry)

  let json
  try {
    json = yXmlFragmentToProsemirrorJSON(entry.ydoc.getXmlFragment('default'))
  } finally {
    // Do not keep a document in memory just because someone exported it.
    docManager.scheduleEviction(entry)
  }

  const title = doc.title || 'Untitled document'
  const bodyContent = json.content ?? []

  let content
  if (format === 'html') {
    content = htmlDocument(title, blocksToHtml(bodyContent))
  } else if (format === 'md') {
    const body = blocksToMarkdown(bodyContent)
    content = `# ${escapeMarkdown(title)}${body ? `\n\n${body}` : ''}\n`
  } else if (format === 'pdf') {
    content = await renderPdf(title, bodyContent)
  } else if (format === 'docx') {
    content = await renderDocx(title, bodyContent)
  } else {
    const body = blocksToText(bodyContent)
    content = `${title}${body ? `\n\n${body}` : ''}\n`
  }

  return {
    filename: `${slugify(title)}.${spec.extension}`,
    contentType: spec.contentType,
    content,
  }
}

module.exports = {
  exportDocument,
  // Exported for tests and reuse.
  slugify,
  blocksToHtml,
  blocksToMarkdown,
  blocksToText,
}
