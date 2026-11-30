import type { Editor } from '@tiptap/core'

/**
 * A small popover with one URL field, anchored under the selection: the
 * editor's answer to `window.prompt` for links and YouTube videos, ported from
 * the hosted product. Resolves with the trimmed value, or null when dismissed
 * (Escape, or a click anywhere else).
 *
 * It is its own `<form>` on `<body>`, outside the composer's form, so Enter
 * applies the link instead of submitting the draft, and typing a URL never
 * marks the draft dirty — the link it makes does that, once applied.
 */
export function askForUrl(
  editor: Editor,
  { label, placeholder = 'https://', value = '', submit = 'Apply' }: {
    label: string
    placeholder?: string
    value?: string
    submit?: string
  },
): Promise<string | null> {
  return new Promise((resolve) => {
    const pop = document.createElement('form')
    pop.className = 'bm-popover'
    pop.setAttribute('role', 'dialog')
    pop.setAttribute('aria-label', label)

    const caption = document.createElement('label')
    caption.className = 'bm-popover-label'
    caption.textContent = label

    const input = document.createElement('input')
    input.type = 'text'
    input.inputMode = 'url'
    input.className = 'bm-popover-field'
    input.placeholder = placeholder
    input.value = value
    input.autocomplete = 'off'
    input.spellcheck = false
    caption.append(input)

    const button = document.createElement('button')
    button.type = 'submit'
    button.className = 'bm-popover-submit'
    button.textContent = submit

    pop.append(caption, button)
    document.body.append(pop)

    const rect = editor.view.coordsAtPos(editor.state.selection.from)
    pop.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - pop.offsetWidth - 8))}px`
    pop.style.top = `${rect.bottom + 10}px`
    input.focus()
    input.select()

    let done = false
    const finish = (result: string | null) => {
      if (done) return
      done = true
      document.removeEventListener('mousedown', away, true)
      pop.remove()
      editor.commands.focus()
      resolve(result)
    }
    const away = (e: MouseEvent) => {
      if (!pop.contains(e.target as Node)) finish(null)
    }

    pop.addEventListener('submit', (e) => {
      e.preventDefault()
      finish(input.value.trim())
    })
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault()
        finish(null)
      }
    })
    document.addEventListener('mousedown', away, true)
  })
}

/** Adds https:// to a bare host; keeps http(s) and mailto as typed. */
export function normalizeUrl(url: string): string {
  if (/^(https?:|mailto:)/i.test(url)) return url
  return `https://${url}`
}
