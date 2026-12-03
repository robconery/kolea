import type { FC } from 'hono/jsx'
import type { FunnelReport, FormFunnel, Health } from '../core/funnel.ts'
import { Stat, delta } from './admin-traffic.tsx'
import { num } from './analytics-parts.tsx'

/**
 * ⭐ Funnel health — directly under Buzz, in the same window.
 *
 * Buzz answers "did anybody come?". This answers "and then what?": which lead
 * magnets bring people in, whether they open what they asked for, whether the
 * sequence behind each form is running and read, and how many of them have
 * bought. The leak list on top names the problems worth fixing first.
 */

const pc = (v: number | null) => (v == null ? '—' : `${Math.round(v * 100)}%`)
const ratio = (a: number, b: number) => (b ? a / b : null)

const HEALTH: Record<Health, { word: string; cls: string; title: string }> = {
  working: { word: 'Working', cls: 'ok', title: 'Signups are coming in and a live sequence follows up.' },
  quiet: { word: 'Quiet', cls: '', title: 'No signups in this window.' },
  'no-follow-up': { word: 'No follow-up', cls: 'warn', title: 'Signups start no sequence.' },
  'follow-up-off': { word: 'Follow-up off', cls: 'bad', title: 'The sequence this form starts is switched off.' },
  'file-unopened': { word: 'File unopened', cls: 'warn', title: 'Fewer than half the people who asked for the file opened the link.' },
}

function headline(r: FunnelReport): string {
  const t = r.totals
  if (!t.newPeople) return `No new subscribers in the last ${r.days} days.`
  const top = [...r.forms].sort((a, b) => b.newPeople - a.newPeople)[0]
  const who = `${num(t.newPeople)} new ${t.newPeople === 1 ? 'subscriber' : 'subscribers'}`
  const via = top && top.newPeople ? `, most through ${top.name}` : ''
  const bought = t.buyers ? ` ${num(t.buyers)} ${t.buyers === 1 ? 'lead has' : 'leads have'} bought since.` : ''
  return `${who}${via}.${bought}`
}

const FileCell: FC<{ f: FormFunnel }> = ({ f }) =>
  !f.file.has ? (
    <span class="faint">No file</span>
  ) : f.file.handed ? (
    <span title={`${f.file.opened} of ${f.file.handed} opened their link`}>
      {pc(ratio(f.file.opened, f.file.handed))} <span class="faint">of {num(f.file.handed)}</span>
    </span>
  ) : (
    <span class="faint">—</span>
  )

export const FunnelHealth: FC<{ report: FunnelReport }> = ({ report: r }) => {
  const t = r.totals
  return (
    <div class="card tr-card fn-card">
      <div class="card-b">
        <div class="tr-top">
          <div>
            <div class="eyebrow">Funnel health · last {r.days} days</div>
            <h2 class="tr-headline">{headline(r)}</h2>
          </div>
        </div>

        <div class="stats tr-stats">
          <Stat
            n={num(t.newPeople)}
            l="New subscribers"
            hi
            d={delta(t.newPeople, t.prevNewPeople)}
            hint={t.prevNewPeople ? `${num(t.prevNewPeople)} the ${r.days} days before` : undefined}
          />
          <Stat
            n={pc(t.visitorRate)}
            l="Visitor → subscriber"
            hint={t.visitors ? `of ${num(t.visitors)} visitors` : 'no site visitors counted'}
          />
          <Stat
            n={pc(ratio(t.opened, t.handed))}
            l="Opened the download"
            hint={t.handed ? `${num(t.opened)} of ${num(t.handed)}` : 'no files handed out'}
          />
          <Stat n={num(t.inSequence)} l="In a sequence now" hint="people in a live sequence" />
          <Stat
            n={pc(ratio(t.finished, t.finished + t.left))}
            l="Finish rate"
            hint={t.finished + t.left ? `${num(t.finished)} finished, ${num(t.left)} left` : 'nobody finished or left'}
          />
          <Stat
            n={pc(ratio(t.buyers, t.leads))}
            l="Leads who bought"
            hint={t.leads ? `${num(t.buyers)} of ${num(t.leads)} leads` : 'no leads yet'}
          />
        </div>

        {r.leaks.length ? (
          <div class="note fn-leaks">
            <strong>Leaks.</strong>
            <ul>
              {r.leaks.map((l) => (
                <li>{l}</li>
              ))}
            </ul>
          </div>
        ) : null}

        <h3 class="tr-h">Lead magnets</h3>
        {r.forms.length === 0 ? (
          <p class="faint">
            No forms yet. <a href="/forms">Make one</a> and its signups show up here.
          </p>
        ) : (
          <div class="tscroll">
            <table class="fn-table">
              <thead>
                <tr>
                  <th>Form</th>
                  <th class="num" title="Every submit, including people already on the list">Signups</th>
                  <th class="num" title="Submits that added a new address">New</th>
                  <th class="num" title="Signups over form views. Needs the view pixel on the page.">Form rate</th>
                  <th class="num" title="Share of personal download links that were opened">Opened file</th>
                  <th class="num" title="People in this form's sequence right now">In sequence</th>
                  <th class="num" title="People who signed up here in the window and have paid since">Bought</th>
                  <th>Health</th>
                </tr>
              </thead>
              <tbody>
                {r.forms.map((f) => {
                  const h = HEALTH[f.health]
                  return (
                    <tr>
                      <td>
                        <a href={`/forms/${f.id}`}>{f.name}</a>
                        <div class="faint fn-sub">
                          {f.sequence ? (
                            <>
                              → <a href={`/sequences/${f.sequence.id}`}>{f.sequence.name}</a>
                              {f.sequence.isActive ? '' : ' (off)'}
                            </>
                          ) : (
                            'starts no sequence'
                          )}
                        </div>
                      </td>
                      <td class="num">{num(f.signups)}</td>
                      <td class="num">{num(f.newPeople)}</td>
                      <td class="num">{f.formRate == null ? <span class="faint">—</span> : pc(f.formRate)}</td>
                      <td class="num">
                        <FileCell f={f} />
                      </td>
                      <td class="num">{f.sequence ? num(f.sequence.activeNow) : <span class="faint">—</span>}</td>
                      <td class="num">
                        {f.leads ? (
                          <span title={`${f.buyers} of ${f.leads} leads`}>
                            {num(f.buyers)}{f.buyers ? <span class="faint"> {pc(ratio(f.buyers, f.leads))}</span> : null}
                          </span>
                        ) : (
                          <span class="faint">—</span>
                        )}
                      </td>
                      <td>
                        <span class={`pill ${h.cls}`} title={h.title}>
                          {h.word}
                        </span>
                      </td>
                    </tr>
                  )
                })}
              </tbody>
            </table>
          </div>
        )}

        <h3 class="tr-h" style="margin-top:32px">
          Sequences
          <a class="fn-more" href="/analytics/sequences">
            Full report
          </a>
        </h3>
        {r.sequences.length === 0 ? (
          <p class="faint">No live sequences.</p>
        ) : (
          <div class="tscroll">
            <table class="fn-table">
              <thead>
                <tr>
                  <th>Sequence</th>
                  <th class="num" title="Enrolled and waiting for the next mail">In it now</th>
                  <th class="num" title="Enrolled in this window">Joined</th>
                  <th class="num" title="Sequence mail sent in this window">Sent</th>
                  <th class="num" title="Opened, machine opens left out">Opened</th>
                  <th class="num">Clicked</th>
                  <th class="num" title="Finished over finished plus chose to leave, in this window">Finished</th>
                </tr>
              </thead>
              <tbody>
                {r.sequences.map((s) => (
                  <tr>
                    <td>
                      <a href={`/sequences/${s.id}`}>{s.name}</a>
                      <div class="faint fn-sub">
                        {s.isActive ? (s.fedBy.length ? `from ${s.fedBy.join(', ')}` : 'live') : 'switched off'}
                      </div>
                    </td>
                    <td class="num">{num(s.activeNow)}</td>
                    <td class="num">{num(s.joined)}</td>
                    <td class="num">{num(s.sent)}</td>
                    <td class="num">{pc(s.openRate)}</td>
                    <td class="num">{pc(s.clickRate)}</td>
                    <td class="num">
                      {s.finished + s.left ? (
                        <span title={`${s.finished} finished, ${s.left} left`}>
                          {pc(ratio(s.finished, s.finished + s.left))}{' '}
                          <span class="faint">of {num(s.finished + s.left)}</span>
                        </span>
                      ) : (
                        <span class="faint">—</span>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  )
}
