// Close, nudge and the unconsented rule (Task 12, as amended by R19). Called hourly by main.
//
//   from GRACE_ENDS:       never-started participants (awaiting intake, or warmup with no turn) are told
//                          and discarded; everyone else in an interview section is moved into strike
//                          through the engine's forceStrike (so nobody reaches consent without the strike
//                          step) and, like those already in strike or awaiting consent, gets one
//                          "we're wrapping up" nudge (awaiting consent: plus a fresh consent link).
//   from GRACE_ENDS + 3 d: everyone not `done` is discarded with the lifecycle farewell, never stopDone.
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

export type LifecycleDeps = {
  loop: Loop
  participants: Participants
  window: { graceEnds: Date }
}

export async function runLifecycle(now: number, d: LifecycleDeps): Promise<void> {
  const graceEnds = d.window.graceEnds.getTime()
  if (now < graceEnds) return
  await d.loop.exclusive(async (ops) => {
    // Re-list inside the chain, so what we act on is current.
    for (const p of d.participants.listByState()) {
      if (p.section === 'done') continue
      const tag = pidTag(p.id)
      try {
        const neverStarted = p.section === 'awaiting_intake' || (p.section === 'warmup' && !ops.started(p.id))
        if (neverStarted) {
          log.event('closed_before_start', { pid: tag })
          await ops.discard(p.id, COPY.closedBeforeStart)
        } else if (now >= graceEnds + UNCONSENTED_AFTER_MS) {
          log.event('unconsented_discard', { pid: tag })
          await ops.discard(p.id, COPY.unconsentedDiscarded)
        } else if (!ops.nudged(p.id)) {
          if (p.queued) continue // the tick un-queues and strikes them; the next run nudges
          let section: Section = p.section
          if (SECTION_ORDER.includes(section) && section !== 'strike') {
            if (ops.hasPendingInbound(p.id)) continue // the tick answers their message with the strike prompt
            if (!(await ops.strike(p.id, now))) continue
            section = d.participants.get(p.id).section
            if (section !== 'strike') continue // stale: leave for next run
          }
          ops.nudge(p.id, [COPY.wrappingUp], now, section === 'awaiting_consent')
          log.event('participant_nudged', { pid: tag })
        }
      } catch (e) {
        log.error('turn_failed', e, { pid: tag }) // one participant's failure must not stop the rest
      }
    }
  })
}
