import { marked } from 'marked'
import type { DocNode } from '../db/schema.ts'

/**
 * Markdown → TipTap document JSON.
 *
 * Needed because the editor only reads `body_json`. Without this, opening a
 * markdown-authored broadcast would show an empty editor and saving it would
 * silently destroy the original text. Conversion happens on load, so nothing is
 * migrated until someone actually edits and saves.
 *
 * Also converts `{{first_name}}` into real mergeTag nodes, so old content gains
 * the same misspelling-proof personalization as new content.
 *
 * ⭐ Images become the editor's `image` node, never their alt text. The editor
 * builds its document from this whenever `body_json` is empty, and its next
 * save writes that document back with `body_md` cleared — so an image turned
 * into words here is an image deleted from the mail. The editor's image is a
 * block, so a picture inside a paragraph splits it: the words before, the
 * picture, the words after. A picture inside a link keeps the link as the
 * node's `href`, which both renderers wrap it in.
 *
 * `images: false` is for markdown a model wrote: it has no business choosing
 * pictures, so an image there stays the words it was before.
 */
export function mdToDoc(md: string, options: { images?: boolean } = {}): DocNode | null {
  const trimmed = md.trim()
  if (!trimmed) return null

  // marked's Token is a discriminated union without an index signature; this
  // walker reads fields generically, so it works against a loose shape.
  const tokens = marked.lexer(trimmed) as unknown as Token[]
  const ctx: Ctx = { images: options.images !== false }
  const content = tokens.flatMap((t) => block(t, ctx))

  return { type: 'doc', content: content.length ? content : [{ type: 'paragraph' }] }
}

type Token = { type: string; [k: string]: unknown }
type Mark = { type: string; attrs?: Record<string, unknown> }
interface Ctx {
  images: boolean
}

function block(token: Token, ctx: Ctx): DocNode[] {
  switch (token.type) {
    case 'heading': {
      const attrs = { level: Math.min(Number(token.depth ?? 2), 6) }
      return liftImages(
        (content) => ({ type: 'heading', attrs, content }),
        inline(token.tokens as Token[] | undefined, String(token.text ?? ''), ctx),
      )
    }

    case 'paragraph':
    case 'text':
      return liftImages(
        (content) => ({ type: 'paragraph', content }),
        inline(token.tokens as Token[] | undefined, String(token.text ?? ''), ctx),
      )

    case 'code':
      return [
        {
          type: 'codeBlock',
          attrs: { language: token.lang ? String(token.lang) : null },
          content: [{ type: 'text', text: String(token.text ?? '') }],
        },
      ]

    case 'blockquote':
      return [
        { type: 'blockquote', content: (token.tokens as Token[] | undefined)?.flatMap((t) => block(t, ctx)) ?? [] },
      ]

    case 'hr':
      return [{ type: 'horizontalRule' }]

    case 'list': {
      const items = (token.items as Token[] | undefined) ?? []
      return [
        {
          type: token.ordered ? 'orderedList' : 'bulletList',
          ...(token.ordered && Number(token.start) > 1 ? { attrs: { start: Number(token.start) } } : {}),
          content: items.map((item) => ({
            type: 'listItem',
            content: listItemContent(((item.tokens as Token[] | undefined) ?? []).flatMap((t) => block(t, ctx))),
          })),
        },
      ]
    }

    case 'space':
      return []

    default: {
      // Unknown block (html, table, def) — keep the raw text rather than drop it.
      const raw = String(token.raw ?? token.text ?? '').trim()
      return raw ? [{ type: 'paragraph', content: [{ type: 'text', text: raw }] }] : []
    }
  }
}

const MERGE_RE = /\{\{\s*(first_name|name|email)\s*\}\}/g

/**
 * A list item must open with a paragraph (the editor's schema says
 * `paragraph block*`). An item that is only a picture gets an empty line first
 * rather than a document the editor would refuse.
 */
function listItemContent(content: DocNode[]): DocNode[] {
  return content[0]?.type === 'paragraph' ? content : [{ type: 'paragraph' }, ...content]
}

/**
 * Pull block images out of a run of inline content: the text either side stays
 * in its own block (`wrap`), the image stands between them. A run with no image
 * comes back as the one block it always was, empty or not.
 */
function liftImages(wrap: (content: DocNode[]) => DocNode, nodes: DocNode[]): DocNode[] {
  if (!nodes.some((n) => n.type === 'image')) return [wrap(nodes)]
  const out: DocNode[] = []
  let run: DocNode[] = []
  const flush = () => {
    const words = trimRun(run)
    if (words.length) out.push(wrap(words))
    run = []
  }
  for (const node of nodes) {
    if (node.type === 'image') {
      flush()
      out.push(node)
    } else {
      run.push(node)
    }
  }
  flush()
  return out
}

/**
 * The space and line breaks that sat between a picture and its neighbours are
 * not words: trimmed off the ends of a run, and a run of nothing else is dropped
 * — otherwise two images on consecutive lines leave a blank paragraph between.
 */
function trimRun(run: DocNode[]): DocNode[] {
  const nodes = run.slice()
  const blank = (n: DocNode | undefined) =>
    n !== undefined && (n.type === 'hardBreak' || (n.type === 'text' && !(n.text ?? '').trim()))
  while (blank(nodes[0])) nodes.shift()
  while (blank(nodes[nodes.length - 1])) nodes.pop()
  const first = nodes[0]
  if (first?.type === 'text') nodes[0] = { ...first, text: (first.text ?? '').trimStart() }
  const last = nodes[nodes.length - 1]
  if (last?.type === 'text') nodes[nodes.length - 1] = { ...last, text: (last.text ?? '').trimEnd() }
  return nodes
}

/** Sources a mail can show. A script or inline-data URL is not a picture. */
const UNSAFE_SRC = /^\s*(javascript|vbscript|data):/i

function inline(tokens: Token[] | undefined, fallback: string, ctx: Ctx): DocNode[] {
  if (!tokens || tokens.length === 0) return withMergeTags(fallback, [])
  return tokens.flatMap((t) => inlineToken(t, [], ctx))
}

function inlineToken(token: Token, marks: Mark[], ctx: Ctx): DocNode[] {
  switch (token.type) {
    case 'text':
    case 'escape':
      return withMergeTags(String(token.text ?? ''), marks)

    case 'strong':
      return ((token.tokens as Token[]) ?? []).flatMap((t) =>
        inlineToken(t, [...marks, { type: 'bold' }], ctx),
      )

    case 'em':
      return ((token.tokens as Token[]) ?? []).flatMap((t) =>
        inlineToken(t, [...marks, { type: 'italic' }], ctx),
      )

    case 'del':
      return ((token.tokens as Token[]) ?? []).flatMap((t) =>
        inlineToken(t, [...marks, { type: 'strike' }], ctx),
      )

    case 'codespan':
      return [{ type: 'text', text: String(token.text ?? ''), marks: [...marks, { type: 'code' }] }]

    case 'link': {
      const linkMarks = [...marks, { type: 'link', attrs: { href: String(token.href ?? '') } }]
      const inner = (token.tokens as Token[]) ?? []
      return inner.length
        ? inner.flatMap((t) => inlineToken(t, linkMarks, ctx))
        : [{ type: 'text', text: String(token.text ?? token.href ?? ''), marks: linkMarks }]
    }

    case 'br':
      return [{ type: 'hardBreak' }]

    case 'image': {
      const src = String(token.href ?? '').trim()
      if (!ctx.images || !src || UNSAFE_SRC.test(src)) {
        return [textNode(String(token.text || '[image]'), marks)]
      }
      // A picture inside a link: the link goes on the image itself, since a
      // block node carries no marks. Bold or italic around a picture means
      // nothing, so the other marks fall away.
      const href = marks.find((m) => m.type === 'link')?.attrs?.href
      return [
        {
          type: 'image',
          attrs: {
            src,
            alt: String(token.text ?? ''),
            title: token.title ? String(token.title) : null,
            ...(href ? { href: String(href) } : {}),
          },
        },
      ]
    }

    default:
      return withMergeTags(String(token.text ?? token.raw ?? ''), marks)
  }
}

/** Split a text run on `{{field}}` and emit mergeTag nodes for each match. */
function withMergeTags(text: string, marks: Mark[]): DocNode[] {
  if (!text) return []
  const out: DocNode[] = []
  let last = 0

  for (const m of text.matchAll(MERGE_RE)) {
    const start = m.index ?? 0
    if (start > last) out.push(textNode(text.slice(last, start), marks))
    out.push({ type: 'mergeTag', attrs: { field: m[1] } })
    last = start + m[0].length
  }
  if (last < text.length) out.push(textNode(text.slice(last), marks))

  return out.filter((n) => n.type !== 'text' || (n.text && n.text.length > 0))
}

function textNode(text: string, marks: Mark[]): DocNode {
  return marks.length ? { type: 'text', text, marks } : { type: 'text', text }
}
