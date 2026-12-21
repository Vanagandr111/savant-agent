/** Pure Markdown/frontmatter helpers for the Atlas note sheet. */

export type EditorMode = 'edit' | 'preview'

export type PreviewBlock =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'quote'; text: string }
  | { kind: 'code'; code: string; language?: string }
  | { kind: 'table'; headers: string[]; rows: string[][] }

export type InlineToken =
  | { kind: 'text'; text: string }
  | { kind: 'code'; text: string }
  | { kind: 'strong'; text: string }
  | { kind: 'em'; text: string }
  | { kind: 'link'; text: string; href: string }
  | { kind: 'wikilink'; label: string; target: string }

export function splitContent(text: string): { header: string; body: string } {
  const match = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(text)
  if (!match) {
    return { header: '', body: text }
  }
  return { header: text.slice(0, match[0].length), body: text.slice(match[0].length) }
}

export function headerWithTitle(header: string, title: string): string {
  const titleLine = `title: ${JSON.stringify(title)}`
  if (!header) {
    return `---\n${titleLine}\n---\n\n`
  }
  if (/^title\s*:.*$/m.test(header)) {
    return header.replace(/^title\s*:.*$/m, titleLine)
  }
  const closing = header.lastIndexOf('---')
  if (closing < 0) {
    return header
  }
  return `${header.slice(0, closing)}${titleLine}\n${header.slice(closing)}`
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, '').replace(/\|$/, '')
  return trimmed.split('|').map(cell => cell.trim())
}

function isTableSeparator(line: string): boolean {
  const cells = splitTableRow(line)
  return cells.length > 0 && cells.every(cell => /^:?-{2,}:?$/.test(cell.replace(/\s/g, '')))
}

/** Minimal Markdown block parser — headings, lists, quotes, code, GFM tables. */
export function parseMarkdown(source: string): PreviewBlock[] {
  const blocks: PreviewBlock[] = []
  const lines = source.replace(/\r\n/g, '\n').split('\n')
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  let quote: string[] = []
  let code: string[] | null = null
  let codeFence = ''
  let codeLanguage = ''

  const flushParagraph = () => {
    if (paragraph.length > 0) {
      blocks.push({ kind: 'paragraph', text: paragraph.join(' ') })
      paragraph = []
    }
  }
  const flushList = () => {
    if (list) {
      blocks.push({ kind: 'list', ordered: list.ordered, items: list.items })
      list = null
    }
  }
  const flushQuote = () => {
    if (quote.length > 0) {
      blocks.push({ kind: 'quote', text: quote.join('\n') })
      quote = []
    }
  }

  for (let index = 0; index < lines.length; index += 1) {
    const raw = lines[index]!
    const trimmed = raw.trim()

    if (code) {
      if (trimmed.startsWith(codeFence)) {
        blocks.push({ kind: 'code', code: code.join('\n'), language: codeLanguage })
        code = null
        codeFence = ''
        codeLanguage = ''
      } else {
        code.push(raw)
      }
      continue
    }

    const fence = /^(```+|~~~+)(.*)$/.exec(trimmed)
    if (fence) {
      flushParagraph()
      flushList()
      flushQuote()
      code = []
      codeFence = fence[1]!
      codeLanguage = (fence[2] || '').trim().split(/\s+/)[0] || ''
      continue
    }

    if (trimmed.startsWith('|') && index + 1 < lines.length && isTableSeparator(lines[index + 1]!)) {
      flushParagraph()
      flushList()
      flushQuote()
      const headers = splitTableRow(trimmed)
      const rows: string[][] = []
      index += 2
      while (index < lines.length && lines[index]!.trim().startsWith('|')) {
        rows.push(splitTableRow(lines[index]!))
        index += 1
      }
      index -= 1
      blocks.push({ kind: 'table', headers, rows })
      continue
    }

    const heading = /^(#{1,6})\s+(.*)$/.exec(raw)
    if (heading) {
      flushParagraph()
      flushList()
      flushQuote()
      // Docusaurus heading anchors {#custom-id} are display-only metadata.
      const headingText = heading[2]!.replace(/\s*\{#[^{}]*\}\s*$/u, '').trim()
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: headingText })
      continue
    }

    const bullet = /^\s*[-*+]\s+(.*)$/.exec(raw)
    const ordered = /^\s*\d+[.)]\s+(.*)$/.exec(raw)
    if (bullet || ordered) {
      flushParagraph()
      flushQuote()
      const isOrdered = Boolean(ordered)
      const item = (ordered ?? bullet)![1]!
      if (list && list.ordered !== isOrdered) {
        flushList()
      }
      if (!list) {
        list = { ordered: isOrdered, items: [] }
      }
      list.items.push(item)
      continue
    }

    if (/^\s*>\s?/.test(raw)) {
      flushParagraph()
      flushList()
      quote.push(trimmed.replace(/^>\s?/, ''))
      continue
    }

    if (!trimmed) {
      flushParagraph()
      flushList()
      flushQuote()
      continue
    }

    flushList()
    flushQuote()
    paragraph.push(trimmed)
  }

  if (code) {
    blocks.push({ kind: 'code', code: code.join('\n'), language: codeLanguage })
  }
  flushParagraph()
  flushList()
  flushQuote()
  return blocks
}

const INLINE_RE = /(`[^`]+`)|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(\[[^\]]+\]\([^)\s]+\))|(\[\[[^[\]\n]+\]\])/g

/** Inline spans → tokens; the sheet turns wikilinks into buttons. */
export function tokenizeInline(text: string): InlineToken[] {
  const tokens: InlineToken[] = []
  let cursor = 0
  INLINE_RE.lastIndex = 0
  let match = INLINE_RE.exec(text)
  while (match) {
    if (match.index > cursor) {
      tokens.push({ kind: 'text', text: text.slice(cursor, match.index) })
    }
    const token = match[0]
    if (token.startsWith('`')) {
      tokens.push({ kind: 'code', text: token.slice(1, -1) })
    } else if (token.startsWith('**')) {
      tokens.push({ kind: 'strong', text: token.slice(2, -2) })
    } else if (token.startsWith('*')) {
      tokens.push({ kind: 'em', text: token.slice(1, -1) })
    } else if (token.startsWith('[[')) {
      const inner = token.slice(2, -2)
      const target = inner.split('|')[0]!.split('#')[0]!.trim()
      const label = inner.includes('|') ? inner.split('|')[1]!.trim() : target
      tokens.push({ kind: 'wikilink', target, label })
    } else {
      const parsed = /^\[([^\]]+)\]\(([^)\s]+)\)$/.exec(token)
      tokens.push({ kind: 'link', text: parsed?.[1] ?? token, href: parsed?.[2] ?? '#' })
    }
    cursor = match.index + token.length
    match = INLINE_RE.exec(text)
  }
  if (cursor < text.length) {
    tokens.push({ kind: 'text', text: text.slice(cursor) })
  }
  return tokens
}
