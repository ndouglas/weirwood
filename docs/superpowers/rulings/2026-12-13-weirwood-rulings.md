# Cross-task rulings (binding; they amend the plan where they differ)

R1. Shared types live in `src/types.ts`, created in Task 1: `Section`, `Tier`, `PidTag` (branded string), `EventName` (string union, extend as needed). `log.ts` imports from it; Task 3 re-exports `Section` and `Tier` from the store and defines `pidTag(id)` there. Why: Task 1's `LogFields` references Task 3's types.

R2. Task 3's `schema.sql` creates every table up front:
- `participants`
- `turns(id, participant_id, role, section, sealed, at)`
- `inbound(id, participant_id, message_id UNIQUE, sealed, received_at, processed_at, lease_until)`
- `outbox(id, participant_id, sealed, created_at, sent_at)`
- `tokens(hash PK, participant_id, kind, expires_at)`
- `ledger(day PK, usd)`
- `derived(participant_id PK, sealed)`
- `meta(key PK, value)`

Every table with `participant_id` has `REFERENCES participants(id) ON DELETE CASCADE`. Later tasks write to these tables and do not redefine them. Why: Task 3's cascade test needs `turns` to exist.

R3. System notes (section briefs, wrap-up, skip) are persisted as `turns` with role `system` at their position. `AnthropicModel` maps them to `{role:'system'}` messages in place, so the history only ever grows by appending (prompt caching and preserved thinking need this). `TurnRequest.systemNotes` means notes added this turn: they are appended to the transcript before the call. Analysis and export ignore system turns. Strike redaction applies only to participant turns.

R4. The engine computes asynchronously and writes synchronously:
- `Engine.handle(pid, text, now): Promise<Effects>` makes the model call and writes nothing.
- `Engine.begin(pid, now): Promise<Effects>` makes the first turn after intake.
- `Engine.apply(pid, effects, inboundIds: number[]): void` applies everything in one better-sqlite3 transaction: append turns, set section, fields, dealt cards, budget spend, mark the inbound messages processed, and insert outbound texts into `outbox`.
- `Effects = { turns: {role, text, section}[]; section?: Section; fields?: Partial<CapturedFields>; dealt?: string[]; spendUsd?: number; outbound: Outbound[]; deferred?: boolean; discard?: boolean }`
- `deferred: true` means "daily cap: leave the inbound unprocessed": `apply` sends the `backTomorrow` copy at most once a day and doesn't mark the inbound processed.
- `discard: true` means the loop discards (R5).

A separate outbox drainer in the loop sends rows and sets `sent_at`. Why: Review Focus 2. A crash before `apply` recomputes (costs one model call). A crash after `apply` resends from the outbox exactly once. No duplicate transcript turns.

R5. Discarding has one entry point, `Loop.discard(pid)`, called by the engine's `stop` confirmation, the consent page's "discard", and the lifecycle. It does a best-effort `chat.leave(convoId)` (decrypt first), then `participants.discard(pid)`. Why: "discard everything now" includes the bot's copy of the DM thread.

R6. `Loop.kick(pid)` is called by the web layer after intake (it runs the concurrency check, then `Engine.begin` or queues). `Loop.notify(pid, text)` puts a message in the outbox (used for goodbye, nudges and approval requests). The web layer receives these as callbacks in `buildApp(deps)`.

R7. `COPY` must also include `changeAfterPublish`, `approvalRequest`, `stopConfirm`, `stopDone`, `pauseAck` and `skipAck`.

R8. `change` (Task 8): in section `done`, before `publishedAt`, it issues a consent link; at or after `publishedAt` it sends `COPY.changeAfterPublish`. Task 14 adds the rule that `setTier` after `meta.exported_at` sets `meta.reexport_needed = 1`.

R9. `FakeChat` (Task 9) records `sent: {convoId, text}[]`, `accepted: string[]` and `left: string[]`, and can be scripted to throw on the next `send`.

R10. Test helpers go in `tests/helpers.ts`: `captureStdout`, `tempDb`, `fixedClock`, `testKeyring`. Create them as needed and reuse them.
R11. Wrapped DEKs are bound to their participant: `Keyring.newDataKey(aad: string)` and `Keyring.unwrap(wrapped, aad: string)` use the aad (the participant id) instead of the constant WRAP_AAD. Change src/crypto.ts and its tests accordingly in Task 3.
R12. Config gains `DELETE_BY` (an ISO date, required). It is passed to `COPY.welcome` and `COPY.goodbye` as `deleteBy`, and shown on `/about`. Add it in the task that first calls those copy functions (Task 10), and add it to the config tests.
R13. The model client (Task 7) labels each participant turn with its turn id in the request text, so strikeSpans can reference ids. Format: prefix `[turn N] `. Do this only for history sent while the section is `strike`. The labels are not stored.
R14. The engine (Task 8) sends the stimulus paragraph (exported from the guide, comments stripped) as its own outbound message on entering `stimulus`, before the model's turn. The model then asks for the participant's first reaction. Why: DM length limit and fidelity to the sources.
R15. System notes go into history only immediately after a participant turn, right before the model call. That covers section briefs on entering a section (applied at the next participant message), wrap-up, and skip. Code-sent copy such as the stimulus paragraph and the edgy reminder is stored as an interviewer turn. buildMessages enforces this: every in-message system turn must have a participant turn before it, and either an interviewer turn or nothing after it. Why: the API's placement rule for mid-conversation system messages.
R16. (Amends R3.) Each confirmed strike span is validated against participant turns, then its quote is replaced with [struck] wherever it appears verbatim in any participant or interviewer turn of that participant. System turns are untouched. Why: spec §5 and §8 say struck material is gone from every tier. Cost if wrong: over-redacting an interviewer line. Paraphrased echoes are not caught; the tier 5 transcript approval is the backstop.
R17. (For Task 10.) The loop's contract with the engine:
- If `apply` returns false, send nothing.
- On `effects.discard`, read the convo id first, call `Loop.discard(pid)` (which deletes everything), then send `COPY.stopDone` directly with `chat.send`, best effort, not through the outbox. Discard comes before the confirmation, so the confirmation can never outlive a failed discard.
- The outbox drainer re-reads unsent rows on every pass. It treats a row that vanished between read and mark-sent as a no-op, and holds no unsent rows across engine calls.
- Never call `engine.handle` speculatively: on "yes" in strike, it redacts.
R18. (For Task 10.) On startup with no stored cursor, call `chat.seedCursor()` and persist the result before the first poll. `pollLog` returns `{events, cursor, more}`: drain while `more` is true. `begin` events are level-triggered, so the loop checks the DB before welcoming, accepting or fetching a profile. Convos with more than two members are ignored and left. Ineligible requests are left with `chat.leave`, so they drop off the request list.
R17a. (Amends R17's discard order, because a bot can't send after leaving.) The order is: delete the data with participants.discard, then send stopDone directly (best effort), then leave the convo (best effort). One discard path is shared by Loop.discard and stop.
R19. (Task 12, amends the brief.) At graceEnds, a participant still before strike is moved into strike through the engine's forceStrike path, never straight to awaiting_consent. Why: spec §5 says nobody reaches consent without the strike step. The nudge goes with the strike prompt. A participant already in strike gets the nudge only. A participant in awaiting_consent gets the nudge and a fresh consent link. At graceEnds+3d, everyone not done is discarded through the single discard path (Loop.discard with a lifecycle-specific farewell COPY), never with stopDone. Lifecycle runs inside the Loop's serial chain, so it never interleaves with a tick. Cost if wrong: one extra DM for people in strike at the cutoff.
R20. (Task 13.) Sealed analysis runs only after graceEnds. It stops when the daily cap is closed or when the $300 total minus a $2 reserve is reached. It retries a participant at most 3 times. Why: spec §9 puts every spend under the daily cap, and spec §12 puts analysis after close. Cost if wrong: analysis takes a few extra days.
R21. (For Task 14.) AnalysisModel.code() returns {status, derived: unknown, usage}, and Derived carries coded:boolean (or equivalent). The export skips uncoded rows. idgaf transcripts must go through the same transcript approval as tier 5, because spec §9 says raw words are read only after the participant approves them. Derived has no edgiest-takes field (it comes from the brief), so the export must not assume one.
R22. (Task 14, amends the brief's bundle shape.) Spec §10 sets the re-identification guards: quotes are never shown next to demographics, intake appears only in bands, the AI-lab question appears only in aggregate, and no cell is under 5. So:
- `participants[]` rows carry rid, isAgent, tier, captured fields, and the paraphrase-tier derived fields (wonderYikes, themes, paraphrases, consciousness). They carry NO intake.
- Intake appears only in crosstabs. Crosstabs cover intake × captured fields AND intake × wonderYikes, with cells under 5 shown as "<5".
- Approved quotes and approved transcripts go in separate top-level arrays, `quotes[]` and `transcripts[]`. Each is shuffled and carries no rid or tier.
- Credit handles go in a separate `credits[]` list, sorted alphabetically and unlinked.
Cost if wrong: Nathan loses per-person demographic joins, which the spec forbids anyway.
R22a. (Amends R22.) Rows carry no `tier`. p-values are rounded to whole percent. Crosstabs get secondary suppression per column, using the column total T that the rows reveal:
- Any cell with n<5 OR T−n<5 is shown as "<5".
- A column never has exactly one suppressed cell; if it would, the next smallest cell is suppressed too.
Why: complementary and homogeneity attacks would re-link intake to rows, and spec §10 says quotes never appear next to demographics. Cost if wrong: thinner crosstabs.
R22b. (Amends R22a.) Suppression iterates over both columns and rows of each intake table until stable: no column and no row has exactly one hidden cell, and every column cell satisfies the n and T−n rules. The bundle's meta gets a note that "<5" means suppressed. Why: row totals can be compared across tables. Cost if wrong: sparser tables.
R23. (Final review I6, budget.) Once total spend reaches $270 (90%), interviews make no more model calls. Participants before strike are force-struck: the strike prompt is code-sent. Participants in strike go to consent through the strikeLimit path. Their yes/no answers are handled in code. The remaining $30 is reserved for analysis. Analysis may spend up to $300 minus a $2 reserve. analyze exits non-zero when capped, and the runbook is corrected. Why: spec §9 promises $300 total and the analysis needs headroom. Cost if wrong: if spend hits $270, the interviews still in progress are cut short.
