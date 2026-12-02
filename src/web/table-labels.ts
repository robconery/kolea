/**
 * Phones read a table as a stack of rows, not a grid of squeezed columns.
 *
 * Each body cell gets its column's header as `data-label`, and the table gets
 * `data-stack`. On a narrow screen the CSS hides the header row, shows each row
 * as a block with its first cell as the title, and every other cell as
 * "LABEL  value" (the label comes from `attr(data-label)`). Wide screens ignore
 * both attributes, so the desktop table is unchanged.
 *
 * Done once, on the way out, so no page has to remember to label its cells.
 */
const strip = (s: string) =>
  s
    .replace(/<[^>]*>/g, '')
    .replace(/[↑↓▲▼]/g, '')
    .replace(/\s+/g, ' ')
    .replace(/"/g, '&quot;')
    .trim()

export function addCellLabels(html: string): string {
  if (!html.includes('<thead')) return html
  return html.replace(/<table\b([^>]*)>([\s\S]*?)<\/table>/g, (whole, attrs: string, inner: string) => {
    const head = inner.match(/<thead\b[^>]*>([\s\S]*?)<\/thead>/)
    if (!head) return whole
    const labels = [...(head[1] ?? "").matchAll(/<th\b[^>]*>([\s\S]*?)<\/th>|<th\b[^>]*\/>/g)].map((m) => strip(m[1] ?? ''))
    if (labels.length < 2) return whole
    const body = inner.replace(/<tbody\b[^>]*>[\s\S]*?<\/tbody>/g, (tb) =>
      tb.replace(/<tr\b[^>]*>[\s\S]*?<\/tr>/g, (row) => {
        let i = 0
        return row.replace(/<td\b/g, () => {
          const label = labels[i++]
          return label ? `<td data-label="${label}"` : '<td'
        })
      }),
    )
    return `<table data-stack${attrs}>${body}</table>`
  })
}
