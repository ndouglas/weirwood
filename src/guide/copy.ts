// NATHAN REVIEW: every participant-facing message the bot sends, in one place.
// Each string must stay within one Bluesky DM (1000 graphemes); tests/guide.test.ts checks.
// Strings that go to the model rather than the participant are marked "model-facing".
//
// Anthropic API terms quoted in `welcome`, from Anthropic's privacy center, fetched 2026-12-13:
// - https://privacy.claude.com/en/articles/7996866 ("How long do you store my organization's data?"):
//   "For Anthropic API users, we automatically delete inputs and outputs on our backend within
//   30 days of receipt or generation, except: [...] If we need to retain them for longer to
//   enforce our Usage Policy (UP) [...] In compliance with the law"; and "We retain inputs and
//   outputs for up to 2 years [...] if your chat is flagged by our automated trust and safety
//   systems as violating our Usage Policy."
//   (Its other exceptions, Files API storage and zero-retention agreements, don't apply here.
//   Its "Covered Models" rule applies only to zero-data-retention organizations.)
// - https://privacy.claude.com/en/articles/7996868 ("Is my data used for model training?"):
//   "By default, we will not use your inputs or outputs from our commercial products (e.g.
//   Claude for Work, Anthropic API, Claude Gov, etc.) to train our models." (The exception is
//   feedback the customer explicitly sends, which this service never does.)

import type { Tier } from '../types.js'

/** The interview's parts as participants see them: warm-up through open floor (the cut step isn't counted). */
export const INTERVIEW_PARTS = 6

const NATHAN = '@tenesm.us'

/** Runtime values the copy needs. Dates are preformatted for humans by the caller. */
export type CopyContext = {
  aboutUrl: string
  /** When everything is deleted. */
  deleteBy: string
  /** Last day "change" works (the report's publication date), if set. */
  changeUntil?: string
  /** idgaf only: they asked to be credited by handle. */
  credit?: boolean
}

/** One line per consent tier, shared by the goodbye DM and the consent page. */
export const TIER_SUMMARY: Record<Tier, string> = {
  discard: "Discard everything now: your transcript, intake answers and numbers are deleted immediately, and you're not counted anywhere.",
  numbers: 'Numbers only: your p-values, ratings and intake bands go into the charts. None of your words.',
  paraphrase: 'Anonymous paraphrase: your ideas may be summarized in the report, never quoted.',
  quotes:
    "Anonymous quotes, approved first: before the report I'll DM you any quote we'd like to use, and only the ones you approve run. Your ideas may also be paraphrased.",
  transcript:
    "Anonymized transcript: I'll DM you the anonymized version to review first. It's published only if you approve it, and you can cut more. Any quotes are still sent to you to approve first, and paraphrase comes with it.",
  idgaf:
    "Whatever you want: anything you said may be used, including your transcript, and you can choose to be credited by handle. You'll still see quotes and the transcript to approve before anything runs.",
}

export const COPY = {
  welcome: (c: Pick<CopyContext, 'aboutUrl' | 'deleteBy'>): string =>
    `Hi! I'm Claude, interviewing for Nathan Douglas's (${NATHAN}) independent study of how the simcluster feels about AI: p(doom), consciousness, a strange new proof, spicy takes. Not affiliated with Anthropic. Adults only (18+).

- Your messages go through Bluesky's DM servers (not end-to-end encrypted) and to Anthropic's API, which deletes them within 30 days (up to 2 years if flagged for a policy violation, or as law requires) and by default doesn't train on them.
- Nathan's server stores them encrypted. Nobody, Nathan included, reads anything until you choose what may be used. That rests on how it's built and on Nathan's word: he runs the server, so it's no cryptographic guarantee against him.
- At the end you cut anything, then choose. Say "stop" any time to delete it all from Nathan's server (backups clear within 2 days).
- Everything is deleted by ${c.deleteBy}.

More: ${c.aboutUrl}
First, a 3-minute form, linked next.`,

  edgyReminder:
    "Next up: edgy takes. Quick reminder before the spicy part: at the end you'll be able to cut anything you said, and nobody reads a word until you've chosen. So say what you actually think. (And no need to be edgier than you are. Mild takes are takes.)",

  strikePrompt:
    "That's the interview. Thank you, truly. Before you choose what may be used: is there anything you said that you'd like cut? Describe it in your own words (\"the bit about my job\", \"everything about my kids\") and I'll show you exactly what I'd remove before removing anything. Cuts are permanent, whatever you choose next. If there's nothing, just say \"nothing\".",

  goodbye: (tier: Tier, c: Omit<CopyContext, 'aboutUrl'>): string => {
    if (tier === 'discard') {
      return "Done: everything from this interview is deleted, and you're not counted anywhere. Thanks for spending the time anyway. If you ever want to start fresh while the study is open, just DM me."
    }
    const credit = tier === 'idgaf' ? (c.credit ? ' Credited by handle, as you asked.' : ' No credit by handle.') : ''
    const until = c.changeUntil ? `until ${c.changeUntil}` : 'until the report is published'
    return `Thank you! That was a real pleasure. Here's what you chose:

${TIER_SUMMARY[tier]}${credit}

Want to change it? DM "change" ${until} and I'll send a fresh link. Everything is deleted by ${c.deleteBy}. The report will be posted by ${NATHAN}.`
  },

  queued: (n: number): string =>
    `You're in! Lots of people are talking with me right now, so you're number ${n} in line. I'll message you here the moment a seat opens. Nothing to do until then.`,

  slowDown:
    "You're quicker than I am! Give me a few minutes to catch up. Your messages are saved, and I'll reply to them all together shortly.",

  backTomorrow:
    "Big day: I've hit today's budget for conversations. Your message is saved, and I'll pick up right where we left off after midnight US Eastern. Sorry for the wait!",

  closed:
    `Thanks for stopping by! This study isn't starting new interviews any more, so I can't take you through it. Watch ${NATHAN} for the report. Nothing about you has been stored.`,

  paused:
    `Thanks for stopping by! The study has paused new interviews for a little while, so I can't start one just now. Please DM me again later, and watch ${NATHAN} for when it's back. Nothing about you has been stored.`,

  notOpenYet:
    `Thanks for coming by early! The study isn't open yet, so I can't start an interview just now. Watch ${NATHAN} for when it opens, then DM me again. Nothing about you has been stored.`,

  /** Sent when someone past intake can't be started after all (budget closed, or the window ended while they waited). */
  closedBeforeStart:
    `Sorry: the study stopped starting new interviews before your turn came up, so I can't take you through it after all. I've deleted everything about you from Nathan's server, your form answers included, and I'm clearing this conversation on my side. Thanks for wanting to take part. Watch ${NATHAN} for the report.`,

  /** Sent once to everyone still in the study when it closes (after the strike prompt, or with the consent link). */
  /**
   * Sent in code after the model's closing reply when a part of the interview ends, so a graceful
   * close never reads as the end of the whole thing. `done` is the part just finished (1..5); `next`
   * names the next part. Parts 3 and 5 are followed at once by the passage or the edgy reminder.
   */
  progress: (done: number, next: string, readyPrompt: boolean): string =>
    `✓ Part ${done} of ${INTERVIEW_PARTS} done. Next: ${next}.${readyPrompt ? " Reply whenever you're ready." : ''}`,

  /** Once, to someone mid-interview and quiet for a day, while the window is open. */
  reminder: (part: number, closes: string): string =>
    `Hi! Just a nudge: your interview is paused partway, at part ${part} of ${INTERVIEW_PARTS}. Pick it up any time by replying here, before the study closes ${closes}. Or say "stop" to delete everything. No pressure either way.`,

  /** Once, to someone who never filled in the intake form and has been quiet for a day; any reply re-sends the link. */
  reminderIntake: (closes: string): string =>
    `Hi! Just a nudge: you haven't filled in the short intake form yet. Reply here any time before the study closes ${closes} and I'll send you a fresh link. Or say "stop" to delete everything. No pressure either way.`,

  wrappingUp:
    "A heads-up: the study has stopped taking interviews, so we're wrapping up. Nothing you've said can be used until you choose, and if you haven't chosen within about three days, everything is deleted automatically. If you haven't had your choice link yet, it comes right after the cut-anything step.",

  /** Farewell for everyone still undecided when the study's closing period runs out. */
  unconsentedDiscarded:
    "The study has closed, and since no choice was made about what may be used, everything you said has been deleted from Nathan's server, your form answers included. I'm clearing this conversation on my side too. Thank you for taking part. Watch " + NATHAN + " for the report.",

  /** Sent once when the loop guard pauses a participant (the same messages arriving on repeat). */
  loopPaused:
    "The same messages seem to be arriving on repeat, so I've paused here in case something's stuck in a loop. Send something different whenever you're ready and we'll carry on.",

  gateRefused:
    "Thanks for coming by! To keep this from becoming free Claude for throwaway accounts, I can only interview accounts that are at least 30 days old with at least 10 posts. Nothing about you has been stored. If that changes while the study is open, come back!",

  agentNeedsOperator:
    "Agents are very welcome here, but only with your operator's say-so. Please come back with them: they need to confirm on the form that they've agreed to this interview. Nothing from this form was saved.",

  /** Model-facing: added once as a system note when a participant reaches 60% of their budget. */
  wrapUp:
    "[Note from the study software] This interview has used most of its length budget. Start moving gently toward the remaining sections: keep to their core questions (especially any numbers and ratings not yet captured), set sectionDone readily, and don't open long new threads. Don't mention budgets or make the participant feel rushed.",

  linkExpired:
    'This link has expired or has already been used. For a fresh one, DM the bot "link". (If you chose to delete everything, there\'s nothing left here: that\'s working as intended.)',

  changeAfterPublish:
    `The report is out now, so choices can't be changed through me any more. If you'd like something removed from it, message Nathan (${NATHAN}) and he'll edit the page by hand.`,

  approvalRequest:
    'Hi again! The report is nearly ready. You said quotes or your anonymized transcript could be used, so here they are to check first (link in the next message), with a short note on how we read you: tell us if we got you right. Tick only what you\'re happy with; anything unticked is left out, and you can cut more. The link lasts 24 hours; DM "link" for a fresh one.',

  stopConfirm:
    'Just checking: "stop" deletes everything (this interview, your intake answers, your numbers) right now, and it can\'t be undone. Send "stop" again within 10 minutes to confirm. Anything else and we carry on.',

  stopDone:
    "Done. Everything on Nathan's server is deleted (its short-lived backups clear within 2 days), and I'm clearing this conversation on my side too. Thanks for your time. If you ever want to start fresh while the study is open, just DM me.",

  pauseAck:
    "Paused. Take as long as you like, hours or days. When you're back, just say anything and we'll pick up where we left off. (If it's busy when you return, you might wait briefly in line.)",

  skipAck: 'Skipped. Moving on.',

  /** Model-facing: added as a system note when the participant types "skip". */
  skipNote:
    '[Note from the study software] The participant typed "skip". Drop the current question without comment and ask the next one. If the skipped question asked for p(doom), p(foom), p(zoo) or which they\'d most like to be wrong about, record "declined" for it. If that leaves this section\'s ground covered, set sectionDone.',

  /** Heads the strike excerpts; each excerpt follows on its own, in quotation marks. */
  strikeShow: "Here's exactly what I'd cut, word for word (long passages are shortened here with …):",

  strikeConfirm: 'Reply "yes" to cut these for good, or "no" to leave them as they are.',

  strikeDone:
    'Cut, for good. Anything else you\'d like removed? Describe it the same way, or say "nothing" if that\'s everything.',

  strikeAgain:
    'Okay, nothing has been cut. Tell me again what you\'d like removed, in other words if you can, or say "nothing" if there\'s nothing.',

  /** Sent in code after a strike-section reply that proposes no cut. */
  strikeNext:
    'If there\'s nothing (more) you\'d like cut, reply "done" and I\'ll send the link to the page where you choose what may be used.',

  /** Sent with the consent link when the strike section has used its model calls (STRIKE_MAX_CALLS). */
  strikeLimit:
    "I've reached my limit for hunting down cuts in this conversation, so let's move on. Anything already cut stays cut. Next, the page where you choose what may be used. If something you wanted cut is still in there and that worries you, \"Discard everything\" on that page deletes it all.",

  noLinkNow:
    "There's no link to send right now: we're mid-interview. The next link, where you choose what may be used, comes at the end.",

  doneHelp:
    'You\'re all set: your choice is saved. DM "change" to change it, or "stop" to delete everything from Nathan\'s server.',

  /** Sent in place of a reply when the model declines to answer (stop_reason "refusal"). */
  modelRefusal:
    "Sorry, I couldn't put together a reply to that one. Could you say it a different way, or we can move on to something else?",

  /** Sent when the model's output was cut off or came back as unusable JSON. */
  modelGlitch: "Sorry, something got garbled on my end. Could you say that again?",
} as const
