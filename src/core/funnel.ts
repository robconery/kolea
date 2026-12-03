import { sql } from 'drizzle-orm'
import type { Db } from '../db/index.ts'

/**
 * ⭐ Funnel health: is the list turning readers into subscribers, subscribers
 * into readers of a sequence, and those into buyers?
 *
 * The dashboard's Buzz card says how many people came. This says what happened
 * to them next, in the same window, one row per lead magnet (form) and one per
 * sequence. Every number is a count over the window, or a rate whose
 * denominator is printed beside it, so a 100% from two people reads as two
 * people.
 *
 * `import` activity is excluded everywhere, as in every growth number: a
 * backfill is not a good week.
 *
 * Nine flat queries however many forms and sequences exist.
 */

export type Health = 'working' | 'quiet' | 'no-follow-up' | 'follow-up-off' | 'file-unopened'

export interface FormFunnel {
  id: number
  name: string
  isActive: boolean
  /** Renders inside the window. 0 when the form is not embedded with the view pixel. */
  views: number
  /** Every submit inside the window, including people already on the list. */
  signups: number
  /** Submits that put a new address on the list. */
  newPeople: number
  /** Signups over views. Null without views to divide by. */
  formRate: number | null
  /** Personal download links handed out in the window, and how many were used. */
  file: { has: boolean; handed: number; opened: number }
  sequence: { id: number; name: string; isActive: boolean; activeNow: number } | null
  /** People who signed up in the window and have paid for something since. */
  buyers: number
  /** Distinct people who signed up in the window: the denominator for `buyers`. */
  leads: number
  health: Health
}

export interface SequenceFunnel {
  id: number
  name: string
  isActive: boolean
  /** Forms that start it. */
  fedBy: string[]
  /** Enrolled and still waiting for a step. */
  activeNow: number
  /** Enrolled inside the window. */
  joined: number
  /** Sequence mail sent inside the window, and the share opened / clicked. */
  sent: number
  openRate: number | null
  clickRate: number | null
  /** Finished over finished + chose to leave, inside the window. */
  finished: number
  left: number
}

export interface FunnelReport {
  days: number
  totals: {
    newPeople: number
    prevNewPeople: number
    /** New people over site visitors in the window. Null without visitors. */
    visitorRate: number | null
    visitors: number
    handed: number
    opened: number
    inSequence: number
    finished: number
    left: number
    leads: number
    buyers: number
  }
  forms: FormFunnel[]
  sequences: SequenceFunnel[]
  /** Plain-words problems worth fixing first, most costly first. */
  leaks: string[]
}

const n = (v: unknown) => Number(v ?? 0)

/** A file handed to at least this many people before "nobody opens it" is a finding. */
const FILE_MIN = 5

export function formHealth(f: Omit<FormFunnel, 'health'>): Health {
  if (f.sequence && !f.sequence.isActive) return 'follow-up-off'
  if (f.signups === 0) return 'quiet'
  if (!f.sequence) return 'no-follow-up'
  if (f.file.has && f.file.handed >= FILE_MIN && f.file.opened / f.file.handed < 0.5) return 'file-unopened'
  return 'working'
}

export async function funnelReport(
  db: Db,
  opts: { days: number; visitors: number; now?: number },
): Promise<FunnelReport> {
  const now = opts.now ?? Date.now()
  const since = now - opts.days * 86_400_000
  const prevSince = since - opts.days * 86_400_000
  const sinceDay = new Date(since).toISOString().slice(0, 10)

  const [formRows, submits, buyersByForm, people, grants, arrivals, enrol, inSeq, exits, mail] = await Promise.all([
    db.all(sql`
      select f.id, f.name, f.is_active, f.sequence_id,
             s.name as seq_name, s.is_active as seq_active,
             f.download_key is not null as has_file,
             coalesce((select sum(v.views) from form_views v
                       where v.form_id = f.id and v.day >= ${sinceDay}), 0) as views
      from forms f
      left join sequences s on s.id = f.sequence_id
    `) as Promise<
      {
        id: number
        name: string
        is_active: number
        sequence_id: number | null
        seq_name: string | null
        seq_active: number | null
        has_file: number
        views: number
      }[]
    >,
    db.all(sql`
      select cast(json_extract(meta, '$.formId') as integer) as id,
             count(*) as signups,
             sum(json_extract(meta, '$.outcome') = 'created') as created,
             count(distinct subscriber_id) as leads
      from activities
      where type = 'form_submitted' and source <> 'import' and occurred_at >= ${since}
      group by 1
    `) as Promise<{ id: number; signups: number; created: number; leads: number }[]>,
    db.all(sql`
      select cast(json_extract(a.meta, '$.formId') as integer) as id,
             count(distinct a.subscriber_id) as n
      from activities a
      where a.type = 'form_submitted' and a.source <> 'import' and a.occurred_at >= ${since}
        and exists (select 1 from sales s where s.subscriber_id = a.subscriber_id
                    and s.status = 'paid' and s.occurred_at >= a.occurred_at)
      group by 1
    `) as Promise<{ id: number; n: number }[]>,
    // Across forms, a person who used two forms is one lead, not two.
    db.get(sql`
      select count(distinct a.subscriber_id) as leads,
             count(distinct case when exists (
               select 1 from sales s where s.subscriber_id = a.subscriber_id
               and s.status = 'paid' and s.occurred_at >= a.occurred_at)
             then a.subscriber_id end) as buyers
      from activities a
      where a.type = 'form_submitted' and a.source <> 'import' and a.occurred_at >= ${since}
    `) as Promise<{ leads: number; buyers: number } | undefined>,
    db.all(sql`
      select form_id as id, count(*) as handed, sum(download_count > 0) as opened
      from download_grants
      where created_at >= ${since}
      group by form_id
    `) as Promise<{ id: number; handed: number; opened: number }[]>,
    db.get(sql`
      select sum(occurred_at >= ${since}) as now, sum(occurred_at < ${since}) as prev
      from activities
      where type = 'subscribed' and source <> 'import' and occurred_at >= ${prevSince}
    `) as Promise<{ now: number | null; prev: number | null } | undefined>,
    db.all(sql`
      select s.id, s.name, s.is_active,
             coalesce(sum(e.status = 'active'), 0) as active_now,
             coalesce(sum(e.enrolled_at >= ${since}), 0) as joined
      from sequences s
      left join sequence_enrollments e on e.sequence_id = s.id
      group by s.id
    `) as Promise<{ id: number; name: string; is_active: number; active_now: number; joined: number }[]>,
    // Only live sequences: somebody parked in a paused one is not being nurtured.
    db.get(sql`
      select count(distinct e.subscriber_id) as n
      from sequence_enrollments e
      join sequences s on s.id = e.sequence_id
      where e.status = 'active' and s.is_active = 1
    `) as Promise<{ n: number } | undefined>,
    // A tag exit (`sequence_cancelled`) is left out on purpose: the usual tag is
    // "bought", and a buyer leaving the pitch is the funnel working.
    db.all(sql`
      select sequence_id as id,
             sum(type = 'sequence_completed') as finished,
             sum(type = 'sequence_opted_out') as left_
      from activities
      where type in ('sequence_completed', 'sequence_opted_out')
        and source <> 'import' and occurred_at >= ${since} and sequence_id is not null
      group by sequence_id
    `) as Promise<{ id: number; finished: number; left_: number }[]>,
    db.all(sql`
      select ss.sequence_id as id,
             count(distinct m.id) as sent,
             count(distinct case when e.type = 'open' and e.machine = 0 then m.id end) as opened,
             count(distinct case when e.type = 'click' then m.id end) as clicked
      from messages m
      join sequence_steps ss on ss.id = m.sequence_step_id
      left join events e on e.message_id = m.id and e.type in ('open', 'click')
      where m.kind = 'sequence' and m.status = 'sent' and m.created_at >= ${since}
      group by ss.sequence_id
    `) as Promise<{ id: number; sent: number; opened: number; clicked: number }[]>,
  ])

  const byId = <T extends { id: number }>(rows: T[]) => new Map(rows.map((r) => [n(r.id), r]))
  const sub = byId(submits)
  const buy = byId(buyersByForm)
  const grant = byId(grants)
  const seq = byId(enrol)
  const exit = byId(exits)
  const sent = byId(mail)

  const forms: FormFunnel[] = formRows
    .map((f) => {
      const s = sub.get(f.id)
      const g = grant.get(f.id)
      const q = f.sequence_id == null ? undefined : seq.get(n(f.sequence_id))
      const views = n(f.views)
      const signups = n(s?.signups)
      const row: Omit<FormFunnel, 'health'> = {
        id: f.id,
        name: f.name,
        isActive: !!f.is_active,
        views,
        signups,
        newPeople: n(s?.created),
        formRate: views ? Math.min(1, signups / views) : null,
        file: { has: !!f.has_file, handed: n(g?.handed), opened: n(g?.opened) },
        sequence:
          f.sequence_id == null
            ? null
            : {
                id: n(f.sequence_id),
                name: f.seq_name ?? '',
                isActive: !!f.seq_active,
                activeNow: n(q?.active_now),
              },
        buyers: n(buy.get(f.id)?.n),
        leads: n(s?.leads),
      }
      return { ...row, health: formHealth(row) }
    })
    // A switched-off form with nothing in the window is history, not a lead magnet.
    .filter((f) => f.isActive || f.signups > 0)
    .sort((a, b) => b.signups - a.signups || b.newPeople - a.newPeople || a.name.localeCompare(b.name))

  const fedBy = new Map<number, string[]>()
  for (const f of formRows) {
    if (f.sequence_id == null || !f.is_active) continue
    const k = n(f.sequence_id)
    fedBy.set(k, [...(fedBy.get(k) ?? []), f.name])
  }

  const sequences: SequenceFunnel[] = enrol
    .map((s) => {
      const m = sent.get(s.id)
      const e = exit.get(s.id)
      const mailed = n(m?.sent)
      return {
        id: s.id,
        name: s.name,
        isActive: !!s.is_active,
        fedBy: fedBy.get(s.id) ?? [],
        activeNow: n(s.active_now),
        joined: n(s.joined),
        sent: mailed,
        openRate: mailed ? n(m?.opened) / mailed : null,
        clickRate: mailed ? n(m?.clicked) / mailed : null,
        finished: n(e?.finished),
        left: n(e?.left_),
      }
    })
    .filter((s) => s.isActive || s.activeNow > 0 || s.joined > 0)
    .sort((a, b) => b.activeNow - a.activeNow || b.joined - a.joined || a.name.localeCompare(b.name))

  const leaks: string[] = []
  for (const f of forms) {
    if (f.health === 'follow-up-off' && f.isActive && f.sequence) {
      leaks.push(`${f.name} starts ${f.sequence.name}, which is switched off. New signups get no follow-up.`)
    }
  }
  for (const s of sequences) {
    if (!s.isActive && s.activeNow > 0) {
      leaks.push(`${s.name} is switched off with ${s.activeNow} ${s.activeNow === 1 ? 'person' : 'people'} waiting for the next mail.`)
    }
  }
  for (const f of forms) {
    if (f.health === 'file-unopened') {
      leaks.push(`Only ${f.file.opened} of ${f.file.handed} people who asked for the file from ${f.name} opened the link.`)
    }
  }

  const newPeople = n(arrivals?.now)
  const totals = {
    newPeople,
    prevNewPeople: n(arrivals?.prev),
    visitorRate: opts.visitors ? newPeople / opts.visitors : null,
    visitors: opts.visitors,
    handed: grants.reduce((t, g) => t + n(g.handed), 0),
    opened: grants.reduce((t, g) => t + n(g.opened), 0),
    inSequence: n(inSeq?.n),
    finished: exits.reduce((t, e) => t + n(e.finished), 0),
    left: exits.reduce((t, e) => t + n(e.left_), 0),
    leads: n(people?.leads),
    buyers: n(people?.buyers),
  }

  return { days: opts.days, totals, forms, sequences, leaks }
}
