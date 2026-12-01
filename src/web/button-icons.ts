/**
 * Icons on the admin's buttons, added on the way out rather than at every call
 * site: there are well over a hundred buttons, and a label is the honest key —
 * "Delete" means the same thing on every screen.
 *
 * Runs over the rendered admin HTML only (never mail, never the public site).
 * A button that already starts with an <svg> is left alone, so a screen can
 * always pick its own.
 */

const P: Record<string, string> = {
  plus: 'M12 5v14M5 12h14',
  upload: 'M12 15V4M7 9l5-5 5 5M5 20h14',
  download: 'M12 4v11M7 10l5 5 5-5M5 20h14',
  sparkle: 'M12 4l1.6 4.4L18 10l-4.4 1.6L12 16l-1.6-4.4L6 10l4.4-1.6zM18.5 15.5l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7z',
  filter: 'M4 5h16l-6 8v5l-4 2v-7z',
  search: 'M11 4a7 7 0 1 0 0 14 7 7 0 0 0 0-14zM20 20l-4-4',
  check: 'M5 12.5l4.5 4.5L19 7.5',
  trash: 'M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3',
  send: 'M21 3L10 14M21 3l-6.5 18-4.5-7-7-4.5z',
  clock: 'M12 7v5l3 2M12 3a9 9 0 1 0 0 18 9 9 0 0 0 0-18z',
  eye: 'M2.5 12S6 5.5 12 5.5 21.5 12 21.5 12 18 18.5 12 18.5 2.5 12 2.5 12zM12 9.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5z',
  edit: 'M4 20h4L19 9l-4-4L4 16zM13.5 6.5l4 4',
  play: 'M8 5.5l11 6.5-11 6.5z',
  pause: 'M9 5.5v13M15 5.5v13',
  copy: 'M9 9h11v11H9zM15 9V4H4v11h5',
  refresh: 'M20 11a8 8 0 1 0-2.4 5.7M20 4v7h-7',
  back: 'M19 12H5M11 6l-6 6 6 6',
  link: 'M10 14a4 4 0 0 0 5.7 0l3-3a4 4 0 0 0-5.7-5.7l-1 1M14 10a4 4 0 0 0-5.7 0l-3 3a4 4 0 0 0 5.7 5.7l1-1',
  x: 'M6 6l12 12M18 6L6 18',
}

/** First match wins, so the specific labels come before the general ones. */
const RULES: Array<[RegExp, string]> = [
  [/^create from template/i, 'copy'],
  [/^(add|new|create)\b/i, 'plus'],
  [/^import/i, 'upload'],
  [/^(export|download)/i, 'download'],
  [/^clean (it )?up/i, 'sparkle'],
  [/^filter/i, 'filter'],
  [/^search/i, 'search'],
  [/^(delete|erase|remove)/i, 'trash'],
  [/^(send|resend)/i, 'send'],
  [/^schedule/i, 'clock'],
  [/^(preview|view)/i, 'eye'],
  [/^(edit|rename)/i, 'edit'],
  [/^(run|switch on|resume|activate|go live)/i, 'play'],
  [/^(switch off|pause|deactivate)/i, 'pause'],
  [/^(duplicate|copy)/i, 'copy'],
  [/^(sync|refresh|retry)/i, 'refresh'],
  [/^(save|fix link|apply|confirm|done)/i, 'check'],
  [/^(back|←)/i, 'back'],
  [/^(cancel|close|dismiss)/i, 'x'],
]

function svg(key: string): string {
  return `<svg class="bi" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${P[key]}"/></svg>`
}

const BTN = /(<(?:a|button)\b[^>]*\bclass="btn\b[^"]*"[^>]*>)(\s*)(?!<svg)([^<\s][^<]*)/g

export function addButtonIcons(html: string): string {
  return html.replace(BTN, (whole, open: string, space: string, label: string) => {
    const rule = RULES.find(([re]) => re.test(label.trim()))
    return rule ? `${open}${space}${svg(rule[1])}${label}` : whole
  })
}
