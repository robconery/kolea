import type { Editor } from '@tiptap/core'
import { askForUrl, normalizeUrl } from './url-field.ts'

/**
 * Selection toolbar. Two modes: normal inline formatting, and a URL field when a
 * CTA button is selected — the button's label is edited inline, so its href needs
 * somewhere to live.
 */
export function buildBubbleMenu(root: HTMLElement, editor: Editor): void {
  const inline = document.createElement('div')
  inline.className = 'bm-bubble-row'

  const buttonRow = document.createElement('div')
  buttonRow.className = 'bm-bubble-row bm-bubble-link'

  const actives: [HTMLElement, () => boolean][] = []

  const btn = (label: string, title: string, run: () => void, active?: () => boolean) => {
    const b = document.createElement('button')
    b.type = 'button'
    b.className = 'bm-bb'
    b.title = title
    b.innerHTML = label
    b.addEventListener('mousedown', (e) => e.preventDefault())
    b.addEventListener('click', run)
    if (active) actives.push([b, active])
    return b
  }

  const setLink = async () => {
    const previous = String(editor.getAttributes('link').href ?? '')
    const url = await askForUrl(editor, { label: 'Link', value: previous, submit: previous ? 'Update' : 'Add link' })
    if (url === null) return
    if (url === '') {
      editor.chain().focus().extendMarkRange('link').unsetLink().run()
      return
    }
    editor.chain().focus().extendMarkRange('link').setLink({ href: normalizeUrl(url) }).run()
  }

  // Ctrl-K (⌘K on a Mac) asks for a link, as the Link button does — the hosted
  // product's shortcut. With nothing selected the address goes in as its own
  // linked text, so a link never needs the mouse. On a call-to-action button it
  // stands aside: the button's link lives in the field in this menu.
  editor.view.dom.addEventListener('keydown', (e) => {
    if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 'k') return
    if (editor.isActive('emailButton')) return
    e.preventDefault()
    if (!editor.state.selection.empty || editor.isActive('link')) {
      void setLink()
      return
    }
    void askForUrl(editor, { label: 'Link', submit: 'Add link' }).then((url) => {
      if (!url) return
      editor
        .chain()
        .focus()
        .insertContent({ type: 'text', text: url, marks: [{ type: 'link', attrs: { href: normalizeUrl(url) } }] })
        // The link mark is inclusive (autolink), so without this the next
        // words you type would join the link.
        .unsetMark('link')
        .run()
    })
  })

  inline.append(
    btn('<b>B</b>', 'Bold', () => editor.chain().focus().toggleBold().run(), () => editor.isActive('bold')),
    btn('<i>I</i>', 'Italic', () => editor.chain().focus().toggleItalic().run(), () => editor.isActive('italic')),
    btn('<s>S</s>', 'Strike', () => editor.chain().focus().toggleStrike().run(), () => editor.isActive('strike')),
    btn('<code>&lt;&gt;</code>', 'Code', () => editor.chain().focus().toggleCode().run(), () => editor.isActive('code')),
    btn('<span class="bm-hl">A</span>', 'Highlight', () => editor.chain().focus().toggleHighlight().run(), () => editor.isActive('highlight')),
    btn('&#128279;', 'Link  ⌘K', () => void setLink(), () => editor.isActive('link')),
    btn('&#8676;', 'Align left', () => editor.chain().focus().setTextAlign('left').run(), () => editor.isActive({ textAlign: 'left' })),
    btn('&#8596;', 'Align center', () => editor.chain().focus().setTextAlign('center').run(), () => editor.isActive({ textAlign: 'center' })),
  )

  // ── CTA button controls
  const urlInput = document.createElement('input')
  urlInput.type = 'text'
  urlInput.placeholder = 'https://…'
  urlInput.className = 'bm-bb-input'
  urlInput.addEventListener('input', () => {
    editor.commands.updateAttributes('emailButton', { href: urlInput.value })
  })
  // A bare host typed here gets its https:// once you're done with the field,
  // not while you type it.
  urlInput.addEventListener('change', () => {
    const value = urlInput.value.trim()
    if (value) editor.commands.updateAttributes('emailButton', { href: normalizeUrl(value) })
  })
  // Enter applies the link and goes back to the button's label, as in the hosted
  // product. preventDefault, or Enter would submit the composer form.
  urlInput.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault()
      urlInput.dispatchEvent(new Event('change'))
      editor.commands.focus()
    }
  })

  const swatches = document.createElement('div')
  swatches.className = 'bm-swatches'
  for (const color of ['#1f6f5c', '#22262b', '#a33224', '#9a5b1e', '#2d5f8a']) {
    const s = document.createElement('button')
    s.type = 'button'
    s.className = 'bm-swatch'
    s.style.background = color
    s.title = color
    s.addEventListener('mousedown', (e) => e.preventDefault())
    s.addEventListener('click', () =>
      editor.commands.updateAttributes('emailButton', { background: color }),
    )
    swatches.append(s)
  }

  const label = document.createElement('span')
  label.className = 'bm-bb-label'
  label.textContent = 'Button link'

  buttonRow.append(label, urlInput, swatches)
  root.append(inline, buttonRow)

  const refresh = () => {
    const isButton = editor.isActive('emailButton')
    inline.style.display = isButton ? 'none' : 'flex'
    buttonRow.style.display = isButton ? 'flex' : 'none'
    if (isButton) {
      const href = String(editor.getAttributes('emailButton').href ?? '')
      // Don't clobber what's being typed.
      if (document.activeElement !== urlInput) urlInput.value = href
    }
    for (const [el, is] of actives) el.classList.toggle('on', is())
  }

  editor.on('selectionUpdate', refresh)
  editor.on('transaction', refresh)
  refresh()
}
