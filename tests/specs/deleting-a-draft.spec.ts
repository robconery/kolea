// Deleting a draft broadcast from the console
//
// A draft is only words nobody has seen, so the operator can throw one away
// from the list or from its own page. Nothing else goes: scheduled mail is
// about to be sent, and sent or cancelled mail carries history (messages,
// numbers, a web page) that must not vanish from a click.
import { beforeAll, describe, expect, it } from 'bun:test'
import { getBroadcast, scheduleBroadcast, startBroadcast } from '../../src/core/broadcasts.ts'
import { aBroadcast, aPerson } from '../support/factories.ts'
import { createWorld, type World } from '../support/world.ts'

const TOMORROW = () => new Date(Date.now() + 24 * 60 * 60 * 1000)

async function aSentBroadcast(world: World): Promise<number> {
  await aPerson(world, { email: 'reader@example.test' })
  const id = await aBroadcast(world, { subject: 'Already out', body: 'Gone to the list.' })
  await startBroadcast(world.env, world.db, id)
  await world.tick()
  return id
}

describe('Feature: deleting a draft broadcast', () => {
  // ───────────────────────────────────────────── happy path

  describe('Scenario: the operator deletes a draft', () => {
    let world: World
    let id: number
    let res: Response

    beforeAll(async () => {
      world = createWorld()
      id = await aBroadcast(world, { subject: 'Half an idea' })
      res = await world.post(`/broadcasts/${id}/delete`, {})
    })

    it('redirects', () => {
      expect(res.status).toBe(302)
    })

    it('goes back to the list saying so', () => {
      expect(res.headers.get('location')).toBe('/broadcasts?flash=Draft deleted.')
    })

    it('removes the draft', async () => {
      expect(await getBroadcast(world.db, id)).toBeFalsy()
    })
  })

  describe('Scenario: the list offers Delete only on drafts', () => {
    let page: string
    let draftId: number
    let sentId: number

    beforeAll(async () => {
      const world = createWorld()
      sentId = await aSentBroadcast(world)
      draftId = await aBroadcast(world, { subject: 'Still writing' })
      page = await (await world.fetch('/broadcasts')).text()
    })

    it('has a delete form for the draft', () => {
      expect(page).toContain(`action="/broadcasts/${draftId}/delete"`)
    })

    it('has no delete form for the sent broadcast', () => {
      expect(page).not.toContain(`action="/broadcasts/${sentId}/delete"`)
    })

    it('asks before deleting', () => {
      expect(page).toContain('Delete this draft? This cannot be undone.')
    })
  })

  describe("Scenario: the draft's own page offers Delete draft", () => {
    let page: string
    let id: number

    beforeAll(async () => {
      const world = createWorld()
      id = await aBroadcast(world, { subject: 'Still writing' })
      page = await (await world.fetch(`/broadcasts/${id}`)).text()
    })

    it('has the button', () => {
      expect(page).toContain('Delete draft')
    })

    it('posts from its own form, never the editor', () => {
      expect(page).toMatch(new RegExp(`<form id="delete-draft" method="post" action="/broadcasts/${id}/delete"`))
    })
  })

  // ───────────────────────────────────────────── refusals

  describe('Scenario: the operator tries to delete a sent broadcast', () => {
    let world: World
    let id: number
    let res: Response

    beforeAll(async () => {
      world = createWorld()
      id = await aSentBroadcast(world)
      res = await world.post(`/broadcasts/${id}/delete`, {})
    })

    it('flashes a warning', () => {
      expect(res.headers.get('location')).toContain('kind=warn')
    })

    it('keeps the broadcast', async () => {
      expect(await getBroadcast(world.db, id)).toBeTruthy()
    })

    it("offers no Delete draft on its page", async () => {
      expect(await (await world.fetch(`/broadcasts/${id}`)).text()).not.toContain('Delete draft')
    })
  })

  describe('Scenario: the operator tries to delete a scheduled broadcast', () => {
    let world: World
    let id: number
    let res: Response

    beforeAll(async () => {
      world = createWorld()
      await aPerson(world, { email: 'reader@example.test' })
      id = await aBroadcast(world, { subject: 'Going out tomorrow' })
      await scheduleBroadcast(world.db, id, TOMORROW())
      res = await world.post(`/broadcasts/${id}/delete`, {})
    })

    it('flashes a warning', () => {
      expect(res.headers.get('location')).toContain('kind=warn')
    })

    it('keeps the broadcast scheduled', async () => {
      expect((await getBroadcast(world.db, id))?.status).toBe('scheduled')
    })
  })

  describe('Scenario: the broadcast does not exist', () => {
    it('is a 404', async () => {
      const world = createWorld()
      expect((await world.post('/broadcasts/999999/delete', {})).status).toBe(404)
    })
  })
})
