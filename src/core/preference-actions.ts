import type { Db } from '../db/index.ts'
import {
  leaveSequence,
  rejoinSequence,
  resubscribeBroadcasts,
  unsubscribeAll,
  unsubscribeBroadcasts,
} from './consent.ts'
import { recordUnsubscribeAttribution } from './events.ts'

/**
 * One choice made on the preference center, applied.
 *
 * `action` is the form's own value (`leave:12`, `rejoin:12`, `unsub_broadcast`,
 * `resub_broadcast`, `unsub_all`); RFC 8058 one-click maps onto `leave:<id>` or
 * `unsub_broadcast`. Returns the `done` marker the page shows, or '' when the
 * action named nothing (an unknown sequence, a hand-edited form).
 *
 * In one place so the page and the event inbox (`core/inbox.ts`) apply a choice
 * the same way: a choice the database refused at the click is applied later from
 * the queue, through exactly this.
 */
export async function applyPreferenceAction(
  db: Db,
  sub: { id: number; email: string },
  action: string,
  fromMessage: number | null,
): Promise<string> {
  const leave = /^leave:(\d+)$/.exec(action)
  const rejoin = /^rejoin:(\d+)$/.exec(action)

  if (leave) {
    if (!(await leaveSequence(db, sub.id, Number(leave[1])))) return ''
    await recordUnsubscribeAttribution(db, sub.id, fromMessage, 'sequence')
    return 'left'
  }
  if (rejoin) {
    await rejoinSequence(db, sub.id, Number(rejoin[1]))
    return 'rejoined'
  }
  if (action === 'unsub_broadcast') {
    await unsubscribeBroadcasts(db, sub.id)
    await recordUnsubscribeAttribution(db, sub.id, fromMessage, 'broadcast')
    return 'unsub_broadcast'
  }
  if (action === 'resub_broadcast') {
    await resubscribeBroadcasts(db, sub.id)
    return 'resub_broadcast'
  }
  if (action === 'unsub_all') {
    await unsubscribeAll(db, sub.id, sub.email)
    await recordUnsubscribeAttribution(db, sub.id, fromMessage, 'all')
    return 'all'
  }
  return ''
}
