export type Section =
  | 'awaiting_intake'
  | 'warmup'
  | 'outlook'
  | 'stimulus'
  | 'ethics'
  | 'edgy'
  | 'open'
  | 'strike'
  | 'awaiting_consent'
  | 'done'

export type Tier = 'discard' | 'numbers' | 'paraphrase' | 'quotes' | 'transcript' | 'idgaf'

/** Opaque participant tag; produced only by `pidTag(id)` in the store. */
export type PidTag = string & { __pid: true }

/** Every loggable event. Extend as tasks add events. */
export type EventName =
  | 'server_started'
  | 'config_loaded'
  | 'turn_sent'
  | 'turn_failed'
  | 'inbound_received'
  | 'model_call'
  | 'chat_error'
  | 'discarded'
  | 'scrub_incomplete'
  | 'participant_started'
  | 'participant_queued'
  | 'participant_promoted'
  | 'refused_closed'
  | 'refused_gate'
  | 'group_left'
  | 'loop_guard_paused'
  | 'rate_limited'
  | 'cursor_seeded'
  | 'closed_before_start'
  | 'participant_nudged'
  | 'unconsented_discard'
  | 'persist_failed'
  | 'web_error'
  | 'analysis_done'
  | 'analysis_skipped'
  | 'analysis_failed'
  | 'analysis_run'
  | 'approval_round'
  | 'approval_recorded'
  | 'credit_failed'
  | 'export_written'
  | 'server_stopping'
  | 'server_stopped'
  | 'lifecycle_failed'
  | 'unhandled_rejection'
  | 'uncaught_exception'
  | 'config_invalid'
  | 'command_failed'
  | 'purge_refused'
  | 'purged'
  | 'purge_aborted'
  | 'left_all'
  | 'serve_refused'
  | 'db_missing'
  | 'analysis_skipped_grace'

export type CapturedFields = {
  pDoom?: number | 'declined'
  pFoom?: number | 'declined'
  pZoo?: number | 'declined'
  wrongAbout?: 'doom' | 'foom' | 'zoo' | 'declined'
  stimulusWonderYikes?: number
  cardRatings?: Record<string, number>
}

export type IntakeAnswers = Record<string, string | string[] | number>
