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
