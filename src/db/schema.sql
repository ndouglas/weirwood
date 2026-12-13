CREATE TABLE IF NOT EXISTS participants (
  id TEXT PRIMARY KEY,
  did_hash TEXT NOT NULL UNIQUE,
  did_sealed BLOB NOT NULL,
  wrapped_key BLOB NOT NULL,
  convo_id_sealed BLOB NOT NULL,
  section TEXT NOT NULL DEFAULT 'awaiting_intake',
  is_agent INTEGER NOT NULL DEFAULT 0,
  tier TEXT,
  credit INTEGER NOT NULL DEFAULT 0,
  intake_sealed BLOB,
  fields_sealed BLOB,
  dealt_json TEXT NOT NULL DEFAULT '[]',
  spent_usd REAL NOT NULL DEFAULT 0,
  queued INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_active_at INTEGER NOT NULL,
  consented_at INTEGER
);

CREATE TABLE IF NOT EXISTS turns (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  role TEXT NOT NULL,
  section TEXT NOT NULL,
  sealed BLOB NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS turns_participant ON turns(participant_id, id);

CREATE TABLE IF NOT EXISTS inbound (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL UNIQUE,
  sealed BLOB NOT NULL,
  received_at INTEGER NOT NULL,
  processed_at INTEGER,
  lease_until INTEGER
);
CREATE INDEX IF NOT EXISTS inbound_participant ON inbound(participant_id, id);

CREATE TABLE IF NOT EXISTS outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  sealed BLOB NOT NULL,
  created_at INTEGER NOT NULL,
  sent_at INTEGER
);
CREATE INDEX IF NOT EXISTS outbox_participant ON outbox(participant_id, id);

CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY,
  participant_id TEXT NOT NULL REFERENCES participants(id) ON DELETE CASCADE,
  kind TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_participant ON tokens(participant_id);

CREATE TABLE IF NOT EXISTS ledger (
  day TEXT PRIMARY KEY,
  usd REAL NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS derived (
  participant_id TEXT PRIMARY KEY REFERENCES participants(id) ON DELETE CASCADE,
  sealed BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
