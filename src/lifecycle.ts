// Close, nudge and the unconsented rule (Task 12, as amended by R19). Called hourly by main.
//
//   from GRACE_ENDS:       never-started participants (awaiting intake, or warmup with no turn) are told
//                          and discarded; everyone else in an interview section is moved into strike
//                          through the engine's forceStrike (so nobody reaches consent without the strike
//                          step) and, like those already in strike or awaiting consent, gets one
//                          "we're wrapping up" nudge (awaiting consent: plus a fresh consent link).
//   from GRACE_ENDS + 3 d: everyone not `done` is discarded with the lifecycle farewell, never stopDone.
//
// The web consent POST runs outside the serial chain and can set `done` at any moment, so each
// participant is re-read right before acting and discards are guarded (`unlessDone`, checked with no
// await before the delete). A participant who couldn't be nudged before +3 d (queued and never promoted,
// pending inbound never answered, or a failed strike) is simply discarded then without a nudge.
//
// Each step is idempotent: the nudge is recorded in meta under `loop:nudged:<pid>` (cleared with the
// participant), and discards are discards. It runs inside the Loop's serial chain and makes no model
// call: forceStrike's strike prompt is code-sent. Never logs content, only pidTag.

import { COPY } from './guide/copy.js'
import { SECTION_ORDER } from './guide/guide.js'
import { log } from './log.js'
import type { Loop } from './loop.js'
import { pidTag, type Participants, type Section } from './store/participants.js'

export const UNCONSENTED_AFTER_MS = 3 * 24 * 60 * 60 * 1000

/** Quiet this long, mid-window, before the one reminder. */
export const REMIND_AFTER_MS = 24 * 60 * 60 * 1000

export type LifecycleDeps = {
  loop: Loop
  participants: Participants
  window: { graceEnds: Date; closes?: Date }
  /** WINDOW_CLOSES as participants read it, e.g. "Monday, December 21". Reminders need both. */
  closesLabel?: string
}

/** Sections that get the reminder: not started (intake), or partway (warm-up through open floor). */
const REMINDABLE: Section[] = ['awaiting_intake', ...SECTION_ORDER.filter((s) => s !== 'strike')]

export async function runLifecycle(now: number, d: LifecycleDeps): Promise<void> {
  const graceEnds = d.window.graceEnds.getTime()
  if (d.window.closes && d.closesLabel && now < d.window.closes.getTime()) await remind(now, d, d.closesLabel)
  if (now < graceEnds) return
  await d.loop.exclusive(async (ops) => {
    for (const id of d.participants.listByState().map((x) => x.id)) {
      const tag = pidTag(id)
      try {
        let p
        try {
          p = d.participants.get(id) // fresh: earlier sends awaited, and the web may have changed this one
        } catch {
          continue // gone
        }
        if (p.section === 'done') continue
        const neverStarted = p.section === 'awaiting_intake' || (p.section === 'warmup' && !ops.started(p.id))
        if (neverStarted) {
          log.event('closed_before_start', { pid: tag })
          await ops.discard(p.id, COPY.closedBeforeStart, true)
        } else if (now >= graceEnds + UNCONSENTED_AFTER_MS) {
          log.event('unconsented_discard', { pid: tag })
          await ops.discard(p.id, COPY.unconsentedDiscarded, true)
        } else if (!ops.nudged(p.id)) {
          if (p.queued) continue // the tick un-queues and strikes them; the next run nudges
          let section: Section = p.section
          if (SECTION_ORDER.includes(section) && section !== 'strike') {
            if (ops.hasPendingInbound(p.id)) continue // the tick answers their message with the strike prompt
            if (!(await ops.strike(p.id, now))) continue
            section = d.participants.get(p.id).section
            if (section !== 'strike') continue // stale: leave for next run
          } else if (d.participants.get(p.id).section === 'done') continue
          ops.nudge(p.id, [COPY.wrappingUp], now, section === 'awaiting_consent')
          log.event('participant_nudged', { pid: tag })
        }
      } catch (e) {
        log.error('turn_failed', e, { pid: tag }) // one participant's failure must not stop the rest
      }
    }
  })
}

/**
 * While the window is open: one reminder to each participant who stopped partway (or never filled in
 * intake) and has been quiet for REMIND_AFTER_MS. Never twice (meta `loop:reminded:<pid>`, cleared with
 * the participant); never to the queued or to anyone whose message is still waiting for the tick.
 */
async function remind(now: number, d: LifecycleDeps, closes: string): Promise<void> {
  await d.loop.exclusive(async (ops) => {
    for (const p of d.participants.listByState({ sections: REMINDABLE, queued: false })) {
      const tag = pidTag(p.id)
      try {
        if (now - p.lastActiveAt < REMIND_AFTER_MS || ops.reminded(p.id) || ops.hasPendingInbound(p.id)) continue
        const text = p.section === 'awaiting_intake' ? COPY.reminderIntake(closes) : COPY.reminder(SECTION_ORDER.indexOf(p.section) + 1, closes)
        ops.remind(p.id, text, now)
        log.event('participant_reminded', { pid: tag })
      } catch (e) {
        log.error('turn_failed', e, { pid: tag })
      }
    }
  })
}
