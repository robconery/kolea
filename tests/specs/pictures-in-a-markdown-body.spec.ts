// STORY-022 — The composer saves what I wrote
// SPEC 3.1
//
// Mail written as markdown (imported, sent over MCP or the REST API) has no
// TipTap document until somebody opens it. The editor builds one from the
// markdown with `mdToDoc`, and its first save writes that document back with
// the markdown cleared. So whatever `mdToDoc` turns a picture into is what the
// mail holds from then on: a picture turned into its alt text is a picture
// deleted, silently, by the act of opening the mail and fixing a typo.
import { beforeAll, describe, expect, it } from 'bun:test'
import { eq } from 'drizzle-orm'
import { createApiKey } from '../../src/core/api-keys.ts'
import { startBroadcast } from '../../src/core/broadcasts.ts'
import { mdToDoc } from '../../src/core/md-to-doc.ts'
import { createTxTemplate } from '../../src/core/transactional.ts'
import { broadcasts, type DevOutboxItem, type DocNode } from '../../src/db/schema.ts'
import { aBroadcast, aPerson, aSequence } from '../support/factories.ts'
import { createWorld, type World } from '../support/world.ts'

const PICTURE = 'https://images.example.test/harbour.jpg'

const blocks = (md: string, options?: { images?: boolean }): DocNode[] =>
  mdToDoc(md, options)?.content ?? []
const typesOf = (nodes: DocNode[]) => nodes.map((n) => n.type)
const images = (nodes: DocNode[]) => nodes.filter((n) => n.type === 'image')
const textOf = (node: DocNode | undefined): string =>
  node?.text ?? (node?.content ?? []).map(textOf).join('')

/** The document the composer was handed: the hidden `body_json` field's value. */
function bodyJsonOn(page: string): DocNode | null {
  const m = /<input type="hidden" name="body_json" value="([^"]*)"/.exec(page)
  if (!m?.[1]) return null
  const raw = m[1]
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&')
  return JSON.parse(raw) as DocNode
}

describe('Feature: a markdown body keeps its pictures', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: a picture on a line of its own', () => {
    let nodes: DocNode[]

    beforeAll(() => {
      nodes = blocks(`Before the picture.\n\n![The harbour at dawn](${PICTURE} "Dawn")\n\nAfter it.`)
    })

    it('becomes an image block between the paragraphs', () => {
      expect(typesOf(nodes)).toEqual(['paragraph', 'image', 'paragraph'])
    })

    it('keeps the picture address', () => {
      expect(nodes[1]?.attrs?.src).toBe(PICTURE)
    })

    it('keeps the alt text as alt text', () => {
      expect(nodes[1]?.attrs?.alt).toBe('The harbour at dawn')
    })

    it('keeps the title', () => {
      expect(nodes[1]?.attrs?.title).toBe('Dawn')
    })

    it('does not leave the alt text behind as words', () => {
      expect(nodes.map(textOf).join(' ')).not.toContain('The harbour at dawn')
    })
  })

  describe('Scenario: a picture in the middle of a sentence', () => {
    let nodes: DocNode[]

    beforeAll(() => {
      nodes = blocks(`Here it is ![harbour](${PICTURE}) and that was it.`)
    })

    it('splits the paragraph around the image', () => {
      expect(typesOf(nodes)).toEqual(['paragraph', 'image', 'paragraph'])
    })

    it('keeps the words before it', () => {
      expect(textOf(nodes[0])).toBe('Here it is')
    })

    it('keeps the words after it', () => {
      expect(textOf(nodes[2])).toBe('and that was it.')
    })
  })

  describe('Scenario: a picture that is a link', () => {
    let image: DocNode | undefined

    beforeAll(() => {
      image = images(blocks(`[![harbour](${PICTURE})](https://example.test/tour)`))[0]
    })

    it('is still an image', () => {
      expect(image?.attrs?.src).toBe(PICTURE)
    })

    it('carries the link as its href', () => {
      expect(image?.attrs?.href).toBe('https://example.test/tour')
    })
  })

  describe('Scenario: pictures on consecutive lines', () => {
    let nodes: DocNode[]

    beforeAll(() => {
      nodes = blocks(`![one](${PICTURE})\n![two](${PICTURE})`)
    })

    it('become two images with nothing between them', () => {
      expect(typesOf(nodes)).toEqual(['image', 'image'])
    })
  })

  describe('Scenario: a picture as a list item', () => {
    let item: DocNode | undefined

    beforeAll(() => {
      item = blocks(`- ![harbour](${PICTURE})\n- a second item`)[0]?.content?.[0]
    })

    it('opens the item with a paragraph, as the editor requires, then the image', () => {
      expect(typesOf(item?.content ?? [])).toEqual(['paragraph', 'image'])
    })
  })

  describe('Scenario: the writer opens a sent broadcast written in markdown', () => {
    let doc: DocNode | null

    beforeAll(async () => {
      const world = createWorld()
      await aPerson(world, { email: 'reader@example.test' })
      const id = await aBroadcast(world, {
        subject: 'A picture from the trip',
        body: `We made it.\n\n![The harbour](${PICTURE})\n\nMore next week.`,
      })
      await startBroadcast(world.env, world.db, id)
      await world.tick()
      doc = bodyJsonOn(await (await world.fetch(`/broadcasts/${id}`)).text())
    })

    it('hands the editor the picture', () => {
      expect(images(doc?.content ?? [])[0]?.attrs?.src).toBe(PICTURE)
    })

    it('hands the editor the words too', () => {
      expect(textOf(doc?.content?.[0])).toBe('We made it.')
    })
  })

  describe('Scenario: the writer opens a markdown draft and it autosaves', () => {
    let saved: DocNode | null | undefined

    beforeAll(async () => {
      const world = createWorld()
      const id = await aBroadcast(world, {
        subject: 'Draft with a picture',
        body: `Look at this.\n\n![The harbour](${PICTURE})`,
      })
      const doc = bodyJsonOn(await (await world.fetch(`/broadcasts/${id}`)).text())
      // What the composer posts when you change only the subject: the document
      // it was handed, untouched.
      await world.post('/broadcasts/autosave', {
        id: String(id),
        subject: 'Draft with a picture, retitled',
        body_json: JSON.stringify(doc),
      })
      const row = await world.db.select().from(broadcasts).where(eq(broadcasts.id, id)).get()
      saved = row?.bodyJson
    })

    it('⭐ still has the picture after the save', () => {
      expect(images(saved?.content ?? [])[0]?.attrs?.src).toBe(PICTURE)
    })
  })

  describe('Scenario: the writer opens a sequence step written in markdown', () => {
    let doc: DocNode | null

    beforeAll(async () => {
      const world = createWorld()
      const seq = await aSequence(world, {
        active: false,
        steps: [{ subject: 'Welcome', body: `Hello.\n\n![The harbour](${PICTURE})` }],
      })
      doc = bodyJsonOn(await (await world.fetch(`/sequences/${seq.id}/steps/${seq.stepIds[0]}`)).text())
    })

    it('hands the editor the picture', () => {
      expect(images(doc?.content ?? [])[0]?.attrs?.src).toBe(PICTURE)
    })
  })

  describe('Scenario: an app sends a template written only in markdown', () => {
    // A template's markdown is made a document at send time, so here the
    // conversion is not just what the editor shows: it is what is mailed.
    let mail: DevOutboxItem

    beforeAll(async () => {
      const world = createWorld()
      await aPerson(world, { email: 'buyer@example.test' })
      const made = await createTxTemplate(world.db, {
        name: 'Welcome aboard',
        subject: 'Welcome aboard',
        bodyJson: null,
        bodyMd: `Thanks for joining.\n\n![The harbour](${PICTURE})`,
      })
      if (!made.ok) throw new Error(made.reason)
      const { token } = await createApiKey(world.db, 'the shop')
      await world.fetch('/api/send', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
        body: JSON.stringify({ to: 'buyer@example.test', template: made.template.slug }),
      })
      await world.settle()
      mail = await world.mailTo('buyer@example.test')
    })

    it('⭐ mails the picture', () => {
      expect(mail.html).toContain(`<img src="${PICTURE}"`)
    })
  })

  // ───────────────────────────────────────────── sad paths

  describe('Scenario: markdown a model wrote', () => {
    let nodes: DocNode[]

    beforeAll(() => {
      nodes = blocks(`Text ![a picture it chose](${PICTURE})`, { images: false })
    })

    it('makes no image: a model does not choose pictures', () => {
      expect(images(nodes)).toEqual([])
    })
  })

  describe('Scenario: an image whose address is a script', () => {
    let nodes: DocNode[]

    beforeAll(() => {
      nodes = blocks('![sneaky](javascript:alert(1))')
    })

    it('makes no image', () => {
      expect(images(nodes)).toEqual([])
    })

    it('keeps the alt text as words instead', () => {
      expect(textOf(nodes[0])).toBe('sneaky')
    })
  })
})
