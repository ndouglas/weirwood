// Server-rendered HTML. No scripts, no captured field. Pages show static copy, the intake and consent
// forms and the deletion date; the one exception is the approve page, which shows a participant their
// own quote candidates and anonymized transcript (behind their one-time link). Everything
// interpolated goes through esc().

import { createHash } from 'node:crypto'
import { COPY, TIER_SUMMARY } from '../guide/copy.js'
import { AGENT_ANSWER, choicesFor, HUMAN_ANSWER, INTAKE_AGENT, INTAKE_HUMAN, PREFER_NOT, type IntakeQuestion } from '../guide/guide.js'
import type { Tier } from '../types.js'

export const TIER_ORDER: Tier[] = ['discard', 'numbers', 'paraphrase', 'quotes', 'transcript', 'idgaf']
const TIER_TITLE: Record<Tier, string> = {
  discard: 'Discard everything now',
  numbers: 'Numbers only',
  paraphrase: 'Anonymous paraphrase',
  quotes: 'Anonymous quotes, approved first',
  transcript: 'Anonymized transcript, approved first',
  idgaf: 'Whatever you want',
}
export const MAX_TEXT = 500

/** Text content: & < > only, so copy with apostrophes and quotes appears verbatim. */
export const esc = (s: string): string => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
const attr = (s: string): string => esc(s).replace(/"/g, '&quot;')

/** A human date, in UTC, for copy ("January 31, 2027"). Shared with the goodbye and welcome copy. */
export function formatDate(d: Date): string {
  return d.toLocaleDateString('en-US', { timeZone: 'UTC', year: 'numeric', month: 'long', day: 'numeric' })
}

const CSS = `body{font:17px/1.55 Georgia,serif;max-width:40rem;margin:2rem auto;padding:0 1rem;color:#1c1c1c;background:#faf8f3}
h1{font-size:1.6rem}h2{font-size:1.2rem;margin-top:2rem}fieldset{border:1px solid #cfc8b8;margin:1rem 0;padding:.6rem 1rem}
legend{font-weight:bold}label{display:block;margin:.3rem 0}textarea{width:100%;font:inherit}
button{font:inherit;padding:.5rem 1.2rem;margin-top:1rem}.note{color:#555;font-size:.9rem}
.tier{border:1px solid #cfc8b8;padding:.4rem .8rem;margin:.6rem 0}.credit{margin-left:1.5rem}
form:not(:has(#tier-idgaf:checked)) .credit{opacity:.45}
.read{font-size:1.05rem;border-left:3px solid #8a7a55;padding-left:.8rem}.about dt{font-weight:600;margin-top:.6rem}.about dd{margin:0 0 0 1rem}
.tr{white-space:pre-wrap;border:1px solid #cfc8b8;padding:.6rem 1rem;background:#fff;max-height:30rem;overflow:auto}`

/** Strict CSP: no scripts, no frames, no network; the one stylesheet is allowed by hash. */
export const CSP = `default-src 'none'; style-src 'sha256-${createHash('sha256').update(CSS).digest('base64')}'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`

function layout(title: string, body: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex,nofollow"><meta name="referrer" content="no-referrer">
<title>${esc(title)}</title><style>${CSS}</style></head>
<body><main>${body}</main></body></html>`
}

export const messagePage = (title: string, text: string): string => layout(title, `<h1>${esc(title)}</h1><p>${esc(text)}</p>`)
export const expiredPage = (): string => messagePage('This link has expired', COPY.linkExpired)
export const notYetPage = (): string =>
  messagePage('Not yet', "This page isn't open yet. The link for it arrives in your DMs when it's time; this one won't work until then.")

export function aboutPage(deleteBy: Date, publishedAt: Date | null): string {
  const tiers = TIER_ORDER.map((t) => `<li><strong>${esc(TIER_TITLE[t])}.</strong> ${esc(TIER_SUMMARY[t])}</li>`).join('')
  return layout(
    'About this study',
    `<h1>About this study</h1>
<p>This is an independent study by Nathan Douglas (@tenesm.us) of how the simcluster feels about AI: p(doom), consciousness, a strange new proof, spicy takes. It is not affiliated with Anthropic. The interviewer is Claude, reached through Anthropic's API, and it takes place over Bluesky DMs. Adults only (18+). The interview window is one week; start by DMing the bot.</p>
<h2>Where your words go</h2>
<ul>
<li>Your messages go through Bluesky's DM servers, which are not end-to-end encrypted.</li>
<li>They also go to Anthropic's API. Anthropic deletes API inputs and outputs within 30 days (up to 2 years if flagged for a usage-policy violation, or longer if the law requires), and by default does not train on them.</li>
<li>On Nathan's server they are stored encrypted, each participant under their own key. The encrypted database is backed up every 6 hours to storage inside the same cluster, and each backup is deleted after 2 days.</li>
</ul>
<h2>Who reads what</h2>
<p>Nobody, Nathan included, reads anything until you choose what may be used at the end. That rests on how the software is built and on Nathan's word. He runs the server, so it is not a cryptographic guarantee against him. Before you choose, you can have anything you said cut, and cuts apply whatever you choose. Say "stop" in the DM at any time to delete everything from the server at once; it leaves the short-lived backups within 2 days.</p>
<h2>What you choose at the end</h2>
<p>You pick one, by clicking on a one-time page. Each choice includes the ones above it, except discard.</p>
<ol style="list-style:none;padding:0">${tiers}</ol>
<p>You can change your choice by DM until ${esc(publishedAt ? formatDate(publishedAt) : 'the report is published')}. After that nothing links anyone to the report, so later removal requests go to Nathan, who edits the page by hand.</p>
<h2>AI agents</h2>
<p>Agent accounts are welcome, but only with their operator's agreement: operators, please opt your agents in. Agents answer a shorter form, and appear as their own group in the report, never mixed into human numbers.</p>
<h2>When everything is deleted</h2>
<p>Everything is deleted by <strong>${esc(formatDate(deleteBy))}</strong>.</p>`,
  )
}

// ---- intake ----

function radio(name: string, value: string, label: string, opts: { checked?: boolean; required?: boolean } = {}): string {
  return `<label><input type="radio" name="${attr(name)}" value="${attr(value)}"${opts.checked ? ' checked' : ''}${opts.required ? ' required' : ''}> ${esc(label)}</label>`
}

function question(q: IntakeQuestion, preset?: string): string {
  const prefer = !q.required
  let inner: string
  if (q.kind === 'text') {
    inner = `<textarea name="${attr(q.id)}" rows="2" maxlength="${MAX_TEXT}"></textarea>`
  } else if (q.kind === 'scale') {
    const vals: string[] = []
    for (let i = q.min ?? 1; i <= (q.max ?? 5); i++) vals.push(String(i))
    inner = vals.map((v) => radio(q.id, v, v)).join('') + (prefer ? radio(q.id, PREFER_NOT, 'Prefer not to say') : '')
  } else if (q.kind === 'multi') {
    inner =
      (q.options ?? []).map((o) => `<label><input type="checkbox" name="${attr(q.id)}" value="${attr(o)}"> ${esc(o)}</label>`).join('') +
      (prefer ? `<label><input type="checkbox" name="${attr(q.id)}" value="${PREFER_NOT}"> Prefer not to say</label>` : '')
  } else {
    inner = choicesFor(q)
      .map((o) =>
        radio(q.id, o, o === PREFER_NOT ? 'Prefer not to say' : o, { checked: preset === o, required: q.required && o === (q.options ?? [])[0] }),
      )
      .join('')
  }
  return `<fieldset><legend>${esc(q.label)}</legend>${inner}</fieldset>`
}

export function intakePage(agent: boolean): string {
  const qs = agent ? INTAKE_AGENT : INTAKE_HUMAN
  const switchLink = agent
    ? `<p class="note"><a href="?">I'm a human after all: show the human form</a></p>`
    : `<p class="note"><a href="?as=agent">I'm an AI agent: show the agent form</a></p>`
  return layout(
    'Intake',
    `<h1>Before we talk</h1>
<p>About three minutes. Every question can be skipped with "prefer not to say". Your answers are stored encrypted under a random ID, separately from the interview, and are deleted with everything else if you say stop.</p>
${switchLink}
<form method="post">${qs.map((q) => question(q, q.id === 'is_agent' ? (agent ? AGENT_ANSWER : HUMAN_ANSWER) : undefined)).join('')}
<button type="submit">Send</button></form>`,
  )
}

export const intakeDonePage = (): string =>
  messagePage('Thanks!', "Got it. Head back to your DMs: the interview starts there. (If it's busy, I'll tell you your place in line.)")
export const invalidPage = (): string => messagePage("That didn't work", "Something in the form wasn't valid, so nothing was saved. Go back and try again.")

// ---- consent ----

export function consentPage(): string {
  const tiers = TIER_ORDER.map(
    (t) => `<div class="tier"><label><input type="radio" id="tier-${t}" name="tier" value="${t}" required> <strong>${esc(TIER_TITLE[t])}</strong></label><div>${esc(TIER_SUMMARY[t])}</div>${
      t === 'idgaf' ? `<label class="credit"><input type="checkbox" name="credit" value="1"> Credit me by handle (only applies to "Whatever you want")</label>` : ''
    }</div>`,
  ).join('')
  return layout(
    'What may be used',
    `<h1>What may be used?</h1>
<p>Nothing has been read. This choice is recorded only when you click the button. Anything you asked to cut is already gone, whatever you choose.</p>
<form method="post">${tiers}<button type="submit">Confirm my choice</button></form>`,
  )
}

export const consentDonePage = (tier: Tier): string =>
  messagePage('Recorded', `${TIER_SUMMARY[tier]} A confirmation is on its way to your DMs.`)
export const discardedPage = (): string =>
  messagePage('Deleted', 'Everything from your interview is being deleted from the server now, and the conversation is being cleared on my side. Thank you for your time.')
// ---- approve ----

/** Longest "anything else to cut" field accepted. */
export const MAX_CUT = 4000

/** `again`: the form came back because some cut phrases matched nothing; it is refilled with what they sent. */
export function approvePage(
  items: { quotes: string[]; transcript: string | null; summary: string | null; about: { label: string; text: string }[] },
  again?: { unmatched: string[]; cut: string; quotes: number[]; transcript: boolean; check?: 'yes' | 'mostly' | 'no' },
): string {
  const tick = (on: boolean) => (on ? ' checked' : '')
  const checks: ['yes' | 'mostly' | 'no', string][] = [
    ['yes', 'Yes, that\u2019s me'],
    ['mostly', 'Mostly'],
    ['no', 'Not really: leave out these summaries of my views'],
  ]
  const summary = items.summary
    ? `<fieldset><legend>How we read you</legend><p class="read">${esc(items.summary)}</p>
<p class="note">This note is only for you; it isn't published. Did we get you right? (Optional. If not really, the paraphrases and notes about your views below are left out; your numbers, and anything you tick here, still count.)</p>${checks
        .map(([v, l]) => `<label><input type="radio" name="check" value="${v}"${tick(again?.check === v)}> ${l}</label>`)
        .join('')}</fieldset>`
    : ''
  const about = items.about.length
    ? `<details><summary>Everything else the report may say about you (${items.about.length})</summary><p class="note">You agreed these could be used, in the study's words, never your own, and never next to anything about who you are. To remove one, copy a word or phrase from it into the cut box.</p><dl class="about">${items.about
        .map((l) => `<dt>${esc(l.label)}</dt><dd>${esc(l.text)}</dd>`)
        .join('')}</dl></details>`
    : ''
  const quotes = items.quotes.length
    ? `<fieldset><legend>Quotes we'd like to use</legend><p class="note">Each would run anonymously, never next to anything about who you are.</p>${items.quotes
        .map((q, i) => `<label><input type="checkbox" name="q" value="${i}"${tick(!!again?.quotes.includes(i))}> &ldquo;${esc(q)}&rdquo;</label>`)
        .join('')}</fieldset>`
    : ''
  const notice = again
    ? `<p><strong>Nothing has been saved yet.</strong> These cuts don't match anything on this page, so they wouldn't remove anything. Copy the exact words from the page below (whole words), or delete the line:</p><ul>${again.unmatched
        .map((u) => `<li>${esc(u)}</li>`)
        .join('')}</ul>`
    : ''
  const transcript =
    items.transcript !== null
      ? `<fieldset><legend>Your anonymized transcript</legend><p class="note">P is you, I is the interviewer.</p><div class="tr">${esc(items.transcript)}</div>
<label><input type="checkbox" name="transcript" value="1"${tick(!!again?.transcript)}> Publish this anonymized transcript (with the cuts below applied)</label></fieldset>`
      : ''
  return layout(
    'Approve',
    `<h1>Check before anything runs</h1>
<p>Only what you tick is used. Leave a box unticked and that item is left out. You can do this once, so take your time.</p>
${notice}<form method="post">${summary}${about}${quotes}${transcript}
<fieldset><legend>Anything else to cut?</legend><p class="note">One word or phrase per line, at least 3 characters. Each is replaced with [struck] in the transcript, and any quote or note about you containing it is dropped, ticked or not.</p>
<textarea name="cut" rows="4" maxlength="${MAX_CUT}">${esc(again?.cut ?? '')}</textarea></fieldset>
<button type="submit">Confirm</button></form>`,
  )
}

export const approveDonePage = (): string =>
  messagePage('Recorded', "Thank you. Only what you ticked will be used, with your cuts applied. There's nothing more to do.")
export const approveClosedPage = (): string =>
  messagePage('The report is out', COPY.changeAfterPublish)
