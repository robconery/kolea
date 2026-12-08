/**
 * Everything in the composer that isn't the editor itself: keeping the draft
 * saved while you write, Ctrl-S / ⌘S, and telling you what happened when you
 * send a preview.
 *
 * The rule this file exists to enforce: *nothing you typed is ever only in the
 * browser*. A shut laptop, a closed tab, a wandering afternoon — none of them
 * should cost you a paragraph. So the draft is written on a timer, retried when
 * a write fails, checked every few seconds against what was last written as a
 * backstop, and written once more on the way out. Every write is a `keepalive` fetch, which outlives the page the
 * way `sendBeacon` does but still hands back the answer when the page is alive
 * to hear it (a beacon cannot, and a new draft needs that answer to learn its
 * id). If you try to leave while something is still unsaved, or the last write
 * failed, the browser asks first.
 *
 * Autosave only ever writes drafts. It cannot send, cannot schedule, and the
 * server refuses it outright on anything past `draft` — the Send button is the
 * only thing in this application that puts mail on the wire.
 */

/** Quiet-fingers delay: how long after the last keystroke a save fires. */
const IDLE_MS = 2000
/** …and the longest we'll go mid-flow without one, however fast you type. */
const MAX_MS = 6000
/**
 * The backstop. Whatever else goes wrong — a timer lost to a sleeping laptop, a
 * script that set a field without an input event so nothing marked the draft
 * dirty — the form is compared with what was last written this often, and
 * written if they differ.
 */
const SAFETY_MS = 10_000
/** Waits between retries after a failed write; the last one repeats. */
const RETRY_MS = [2000, 5000, 10_000, 30_000]
/**
 * Browsers refuse a `keepalive` body over 64 KiB (all of a page's in-flight
 * keepalive requests share that budget). Past this, a write is a plain fetch:
 * it still lands unless the page is closing, and the leave prompt covers that.
 */
const KEEPALIVE_MAX = 60_000

interface Composer {
  form: HTMLFormElement
  /** Flushes the editor document into the hidden field before we read the form. */
  sync: () => void
  status: HTMLElement | null
  idleTimer: number | null
  retryTimer: number | null
  deadline: number | null
  inFlight: Promise<void> | null
  /** Something on screen has not been handed to a write yet. */
  dirty: boolean
  /** The last write did not land. Cleared by the next one that does. */
  failed: boolean
  /** Failed writes in a row, for the retry backoff. */
  attempts: number
  /** The last write was the server's considered "no", which a retry repeats. */
  refused: boolean
  /** The Save button is navigating away with the form; nothing to warn about. */
  submitting: boolean
  /** The form as the server last accepted it (`snapshot`), for the backstop. */
  saved: string
}

let composer: Composer | null = null

export function attachComposer(form: HTMLFormElement, sync: () => void): void {
  if (!form.dataset.autosave) return

  composer = {
    form,
    sync,
    status: document.querySelector<HTMLElement>('[data-save-state]'),
    idleTimer: null,
    retryTimer: null,
    deadline: null,
    inFlight: null,
    dirty: false,
    failed: false,
    attempts: 0,
    refused: false,
    submitting: false,
    saved: '',
  }
  const c = composer
  // What is on screen at load is what the server already has (or, on a new
  // draft, nothing worth a row). Taken once the rest of the page's scripts have
  // run (the panels attached after this may fill fields of their own), and
  // after `sync`, so the editor's own document is the baseline rather than the
  // server's rendering of it — or an untouched draft would save on every load.
  setTimeout(() => {
    if (!c.dirty && !c.inFlight) c.saved = (sync(), snapshot(new FormData(form)))
  }, 0)

  // The sidebar settings and the subject count as changes too — an audience you
  // picked and never saved is just as lost as a paragraph.
  form.addEventListener('input', markDirty)
  form.addEventListener('change', markDirty)

  // The page is being hidden or closed: write now, with a request that survives
  // the unload. Hidden covers the tab switch and the laptop lid, which never
  // fire pagehide; pagehide covers the close on browsers that skip hidden.
  addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') flush()
  })
  addEventListener('pagehide', flush)

  // Leaving with words that have not landed: start the write, and ask. The
  // prompt is the browser's own; the save goes either way.
  window.addEventListener('beforeunload', (e) => {
    if (c.submitting) return
    if (!c.dirty && changed(c)) c.dirty = true
    flush()
    if (c.dirty || c.failed || c.inFlight) {
      e.preventDefault()
      // Older Chromium shows the prompt only when returnValue is set.
      e.returnValue = ''
    }
  })

  // The backstop. Skipped while a write is out or a retry is already booked,
  // and after the server's considered "no" (a refusal with a reason), which
  // asking again every few seconds would only repeat. Your next edit still tries.
  setInterval(() => {
    if (c.inFlight || c.retryTimer !== null || c.submitting || c.refused) return
    if (c.dirty || changed(c)) void save()
  }, SAFETY_MS)

  // Save is a plain submit that navigates; stop the timers so they can't race
  // it. On `document`, not the form, so it runs after every listener on the
  // form: the slop coach can hold a Save (preventDefault), and a held Save has
  // saved nothing — the draft must stay dirty and the timers keep running.
  document.addEventListener('submit', (e) => {
    if (e.target !== form || e.defaultPrevented) return
    // A write is still out. On a new draft it is the one creating the row, and
    // this form still posts to "create" with no id: let it through now and the
    // draft is filed twice. Hold the submit until the write lands (it adopts
    // the id and the edit route), then submit again.
    if (c.inFlight) {
      e.preventDefault()
      const submitter = (e as SubmitEvent).submitter
      void c.inFlight.then(() => form.requestSubmit(submitter instanceof HTMLElement ? submitter : undefined))
      return
    }
    clearTimers()
    c.dirty = false
    c.submitting = true
  })

  wirePreview(form)
  setStatus('')
}

/**
 * Ctrl-S (⌘S on a Mac), the hosted product's save shortcut, for every page the
 * editor bundle loads on.
 *
 * Where the page autosaves, it saves the draft now, through the same write the
 * timer uses, so the save-state text answers it and nothing navigates. Where it
 * doesn't, it presses the button marked `data-save-shortcut` through its form,
 * like a click, so anything listening for the submit (the slop coach) still
 * sees it. A page with neither keeps the browser's own Save. Capture phase on
 * `window`, so it works wherever focus is — editor, subject, sidebar — and
 * nothing inside the page can swallow it first.
 *
 * Shift is left alone: ⇧⌘S is strikethrough in the editor.
 */
export function attachSaveShortcut(): void {
  window.addEventListener(
    'keydown',
    (e) => {
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey || e.key.toLowerCase() !== 's') return
      if (composer) {
        e.preventDefault()
        // Holding the keys down repeats the event; one save is the answer.
        if (!e.repeat) void save(true)
        return
      }
      // A page with no marked button keeps the browser's own Save. A page with
      // one never opens that dialog, even when focus is somewhere the shortcut
      // has nothing to press (the link field, another form).
      if (!document.querySelector('[data-save-shortcut]')) return
      e.preventDefault()
      const button = saveButton()
      if (!button || button.disabled || !button.form || e.repeat) return
      button.form.requestSubmit(button)
    },
    true,
  )
}

/**
 * The button Ctrl-S presses. A page can hold more than one form (a form's
 * settings above its reply), so the one you are typing in decides: its own
 * marked button, or none at all — pressing another form's Save would navigate
 * away from what you were typing.
 */
function saveButton(): HTMLButtonElement | null {
  const active = document.activeElement
  const here = active instanceof HTMLElement && active !== document.body ? active.closest('form') : null
  if (here) {
    const own = [...document.querySelectorAll<HTMLButtonElement>('[data-save-shortcut]')].find((b) => b.form === here)
    return own ?? null
  }
  return document.querySelector<HTMLButtonElement>('[data-save-shortcut]')
}

/** Something changed. Save soon, and no later than `MAX_MS` from the first edit. */
export function markDirty(): void {
  const c = composer
  if (!c) return
  c.dirty = true
  // A failed write says so until one lands; "Unsaved" would hide that.
  if (!c.failed) setStatus('Unsaved')

  const now = Date.now()
  if (c.deadline === null) c.deadline = now + MAX_MS
  if (c.idleTimer !== null) clearTimeout(c.idleTimer)
  c.idleTimer = window.setTimeout(() => void save(), Math.max(0, Math.min(IDLE_MS, c.deadline - now)))
}

function clearTimers(): void {
  const c = composer
  if (!c) return
  if (c.idleTimer !== null) clearTimeout(c.idleTimer)
  if (c.retryTimer !== null) clearTimeout(c.retryTimer)
  c.idleTimer = null
  c.retryTimer = null
  c.deadline = null
}

/**
 * Write the draft now and resolve once it has landed (or failed).
 *
 * Saves are serialised rather than cancelled: if one is in flight the next
 * waits for it, so two requests can never race to write the same row and the
 * older one can never win — and a brand-new draft's second write always carries
 * the id its first one created, so it updates rather than filing a copy.
 */
export function save(loud = false): Promise<void> {
  const c = composer
  if (!c) return Promise.resolve()
  if (c.inFlight) return c.inFlight.then(() => (c.dirty ? save(loud) : loud && !c.failed ? toast('Saved.') : undefined))

  clearTimers()
  c.sync()
  const body = new FormData(c.form)
  const sent = snapshot(body)
  const wasFailed = c.failed
  c.dirty = false
  setStatus('Saving…')

  const run = fetch(c.form.dataset.autosave as string, {
    method: 'POST',
    body,
    headers: { Accept: 'application/json' },
    credentials: 'same-origin',
    // An expired Access session answers with a redirect to its login page on
    // another origin. Followed, that is an opaque CORS failure; held, it is a
    // reason we can name.
    redirect: 'manual',
    keepalive: sizeOf(body) < KEEPALIVE_MAX,
  })
    .then(async (res) => {
      if (res.type === 'opaqueredirect') {
        failed(c, 'your sign-in has expired. Open the console in another tab to sign in; this retries on its own', true)
        return
      }
      const data = (await res.json().catch(() => null)) as SaveResponse | SaveRefusal | null
      if (!res.ok || !data?.ok) {
        // A refusal with a reason is the server's considered "no" (the draft
        // was sent, or deleted): retrying on a timer would only repeat it. Your
        // next edit still tries again. Anything else is a blip, and retried.
        const reason = data && !data.ok ? data.reason : ''
        failed(c, reason, !reason)
        return
      }
      adoptRecord(c.form, data)
      c.saved = sent
      c.failed = false
      c.refused = false
      c.attempts = 0
      // Typed into while the write was out: those words are not in it.
      setStatus(c.dirty ? 'Unsaved' : `Saved ${clock()}`)
      // You asked (Ctrl-S), so you get an answer you can't miss. A failure
      // that has now cleared gets one too. A timed save gets the small pill
      // at the bottom: seen if you look, gone before it is in the way.
      if (loud || wasFailed) toast('Saved.')
      else if (!c.dirty) pulse(`Saved ${clock()}`)
    })
    .catch(() => {
      // Offline, or the Worker blinked. The draft is still in the editor.
      failed(c, '', true)
    })
    .finally(() => {
      c.inFlight = null
    })

  c.inFlight = run
  return run
}

/** A write that did not land: keep the draft dirty, say so, and maybe retry. */
function failed(c: Composer, reason: string, retry: boolean): void {
  // Toast the first failure only; the retries keep the status line current.
  if (!c.failed) toast(reason ? `Not saved: ${reason}` : 'Not saved. Retrying.', true)
  c.dirty = true
  c.failed = true
  c.refused = !retry
  if (!retry) {
    setStatus(`Not saved — ${reason}`, true)
    return
  }
  const wait = RETRY_MS[Math.min(c.attempts, RETRY_MS.length - 1)] as number
  c.attempts++
  setStatus(reason ? `Not saved — ${reason}` : `Not saved — retrying in ${Math.round(wait / 1000)}s`, true)
  if (c.retryTimer !== null) clearTimeout(c.retryTimer)
  c.retryTimer = window.setTimeout(() => {
    c.retryTimer = null
    void save()
  }, wait)
}

/** Flash the autosave pill above the save bar (`.autosaved` in layout.tsx). */
function pulse(msg: string): void {
  const el = document.querySelector<HTMLElement>('[data-saved-pulse]')
  if (!el) return
  el.textContent = msg
  // Restart the fade when saves land close together.
  el.classList.remove('on')
  void el.offsetWidth
  el.classList.add('on')
}

/** Show a toast through the page's TOAST_JS (layout.tsx), when it is there. */
function toast(msg: string, warn = false): void {
  ;(window as unknown as { kToast?: (m: string, w?: boolean) => void }).kToast?.(msg, warn)
}

/** The server's "no": a draft that has left draft, or a row that is gone. */
interface SaveRefusal {
  ok: false
  reason: string
}

interface SaveResponse {
  ok: true
  /** The row that was written — new on the first save of a new draft. */
  id: number
  /** Where this draft lives, so a reload after an accident finds it. */
  url: string
  /** Where the Save button should post from now on. */
  action: string
}

/**
 * The first autosave of a brand-new draft creates the row. From that moment the
 * page is editing something that exists, so the form has to stop posting to the
 * "create" route — otherwise pressing Save would file a second copy — and the
 * address bar has to name the draft, so a reload lands on it rather than on an
 * empty composer.
 */
function adoptRecord(form: HTMLFormElement, data: SaveResponse): void {
  if (form.dataset.recordId === String(data.id)) return
  form.dataset.recordId = String(data.id)
  form.action = data.action
  const id = form.querySelector<HTMLInputElement>('input[name="id"]')
  if (id) id.value = String(data.id)
  history.replaceState(null, '', data.url)
}

/**
 * The page is going away (or out of sight): write whatever is dirty now.
 *
 * Through `save()`, never a bare beacon: a beacon carries no answer, so on a new
 * draft the form would never learn the id the beacon created, and the next
 * write — the moment the tab comes back — would create a second draft.
 */
function flush(): void {
  const c = composer
  if (!c?.dirty || c.submitting) return
  void save()
}

/**
 * The form as one string, to tell whether anything changed since the last
 * write. `id` is left out: adopting a new draft's id is not an edit.
 */
function snapshot(body: FormData): string {
  const parts: string[] = []
  for (const [k, v] of body) {
    if (k === 'id') continue
    parts.push(`${k}=${typeof v === 'string' ? v : `${v.name}:${v.size}`}`)
  }
  return parts.join('\u0000')
}

/** Does the form differ from what the server last accepted? */
function changed(c: Composer): boolean {
  c.sync()
  return snapshot(new FormData(c.form)) !== c.saved
}

/** Roughly how many bytes a form will post: enough to stay under the keepalive cap. */
function sizeOf(body: FormData): number {
  let n = 0
  for (const [k, v] of body) n += k.length + (typeof v === 'string' ? new Blob([v]).size : v.size) + 64
  return n
}

function setStatus(text: string, bad = false): void {
  const el = composer?.status
  // Called on every keystroke, so it writes to the DOM only when the words
  // actually change.
  if (!el || (el.textContent === text && el.classList.contains('bad') === bad)) return
  el.textContent = text
  el.classList.toggle('bad', bad)
}

function clock(): string {
  return new Date().toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}

/* ─────────────────────────────────────────────────────── the preview dialog */

/**
 * Sending a preview is the one button here that reaches the outside world, and
 * a page that merely blinks gives you no idea whether it did. So it opens a
 * dialog, says who it is sending to, and stays open until the send has actually
 * come back — landed or refused.
 *
 * Without JavaScript the button is still a plain submit that saves and sends;
 * this only takes over when it can do better.
 */
function wirePreview(form: HTMLFormElement): void {
  const button = form.querySelector<HTMLButtonElement>('button[name="preview"]')
  const url = form.dataset.preview
  if (!button || !url) return

  button.addEventListener('click', (e) => {
    e.preventDefault()
    void runPreview(form, button, url)
  })
}

async function runPreview(
  form: HTMLFormElement,
  button: HTMLButtonElement,
  url: string,
): Promise<void> {
  const to = button.dataset.to ?? 'your own address'
  const dialog = openDialog('Sending a preview', `One copy, on its way to ${to}.`, true)

  // The preview must show what is on screen, so the draft goes first.
  await save()
  const id = form.dataset.recordId
  if (!id) {
    fillDialog(dialog, "Couldn't send", 'The draft has not saved yet, so there is nothing to send.', true)
    return
  }

  try {
    const body = new FormData()
    body.set('id', id)
    const res = await fetch(url, { method: 'POST', body })
    const data = (await res.json().catch(() => null)) as
      | { ok: true; to: string }
      | { ok: false; reason: string }
      | null

    if (data?.ok) {
      fillDialog(dialog, 'Preview sent', `One copy is on its way to ${data.to}. Nobody else was mailed.`)
    } else {
      fillDialog(dialog, 'Nothing was sent', data?.reason ?? 'The send failed. Nothing left the building.', true)
    }
  } catch {
    fillDialog(dialog, 'Nothing was sent', 'The request never reached the server. Nothing left the building.', true)
  }
}

function openDialog(title: string, body: string, busy = false): HTMLDialogElement {
  let dialog = document.querySelector<HTMLDialogElement>('.bm-modal')
  if (!dialog) {
    dialog = document.createElement('dialog')
    dialog.className = 'bm-modal'
    dialog.innerHTML =
      '<div class="bm-modal-in"><h2 data-title></h2><p data-body></p>' +
      '<div class="bm-modal-foot"><button type="button" class="btn primary" data-close>Close</button></div></div>'
    dialog.querySelector('[data-close]')?.addEventListener('click', () => dialog?.close())
    document.body.append(dialog)
  }
  fillDialog(dialog, title, body, false, busy)
  if (!dialog.open) dialog.showModal()
  return dialog
}

function fillDialog(
  dialog: HTMLDialogElement,
  title: string,
  body: string,
  bad = false,
  busy = false,
): void {
  const t = dialog.querySelector('[data-title]')
  const b = dialog.querySelector('[data-body]')
  if (t) t.textContent = title
  if (b) b.textContent = body
  dialog.classList.toggle('bad', bad)
  dialog.classList.toggle('busy', busy)
  // Nothing to close while the send is still out; the button appears with the
  // answer, so a dialog can't be dismissed into ambiguity.
  dialog.querySelector<HTMLElement>('[data-close]')?.toggleAttribute('hidden', busy)
}
