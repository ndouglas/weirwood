# Weirwood: an interview study of the simcluster

**Date:** 2026-12-13
**Owner:** Nathan Douglas (@tenesm.us)
**Status:** approved by Nathan, 2026-12-13
**Name:** "Weirwood" is a placeholder (Claude's call): in ASOIAF people say their secrets aloud to heart trees, and the tree keeps them. Rename freely.

## 1. Intent

Run an in-depth, opt-in interview study of the Bluesky "simcluster" (the self-aware cluster of AI-knowers: AI art, simulator theory, agent accounts, atproto tinkerers), in the spirit of Anthropic's AI-conducted interview studies ("What 81,000 people want from AI"; the Anthropic Institute's "Your thoughts on AI"). Each participant has a long, curious conversation with an AI interviewer over Bluesky DMs, and the cluster gets a public report back.

The prompt was @yetanotheruseless.com's post (https://bsky.app/profile/yetanotheruseless.com/post/3n4lahqt5c22z): among informed, smart people, what correlates with reacting to the same AI developments with *wonder* vs. *yikes*? Replies proposed correlates: young kids, personal risk tolerance, privilege.

What Nathan most wants to learn: people's outlooks (bloom vs. doom, p(doom)/p(foom)/p(zoo)), their feelings about machine consciousness and ethics, and their edgiest opinions. He spent hours on Anthropic's interview and enjoyed it; the interview should be that kind of experience: deep, unhurried, fun.

**Privacy is the first value.** Nobody, Nathan included, sees anything a participant says until that participant chooses, at the end, what may be used. All data is deleted after the report.

## 2. Goals, non-goals, anti-goals

**Goals**
- An interview people enjoy and want to keep going with, that can run for hours across days.
- Comparable answers on a core set (the three p's, the shared stimulus, the provocation deck) so the report can show where the cluster splits and what travels together.
- A consent model that lets people speak freely first and decide later, including striking specific things.
- A public report (one page plus a Bluesky thread) that is interesting to the cluster and safe for the people in it.

**Non-goals**
- Not a representative or statistically rigorous survey. n will be tens, maybe a hundred-odd. Correlations are exploratory and reported as such.
- Not a permanent service or dataset. It runs for a window, reports, and is deleted.
- Not a Ravenry feature. Separate repo, separate bot, separate namespace.

**Anti-goals (failure even if it technically works)**
- Anyone, including Nathan, reading a transcript before its consent step, or a discarded transcript ever being read.
- A participant being identifiable from the report (quote + demographics + timing in a small cluster).
- Message content in logs, metrics, traces, error reports, backups, or Loki.
- The interviewer arguing, judging, moralizing, or nudging people toward edgier answers than they'd give.
- The bot cold-DMing people. Participants come to it.
- Overclaiming: the bot must not promise cryptographic secrecy it doesn't have.

## 3. Constraints and facts the design rests on

- **Bluesky DMs** (`chat.bsky.convo.*`, reached through the Bluesky chat service via the `atproto-proxy: did:web:api.bsky.chat#bsky_chat` header) are not end-to-end encrypted. Bluesky's servers hold the messages; the bot can delete only its own copy. Message text is limited to roughly 1,000 graphemes. The bot's app password needs DM access. Who may DM the bot is set by its `chat.bsky.actor.declaration` (`allowIncoming`). *Builder: verify each against the current lexicons before relying on it.*
- **Every participant message is sent to the Anthropic API.** Disclose this, with Anthropic's current API retention and no-training terms. *Builder: look up and quote the current terms; don't paraphrase from memory.*
- **Nathan operates the server and holds the keys.** "Nobody sees it" is enforced by how it's built and by Nathan's word, not by cryptography against the operator. Say exactly that.
- **Goldentooth conventions** (from `~/Projects/goldentooth/gitops/apps/newcombot` and Ravenry's `deploy/`): Flux, kustomize, SOPS secrets, image automation, ingress per app, `local-path` or `seaweedfs` storage. Backups are per-app CronJobs, so an app without one is not backed up.
- **The cluster** (sweep of ~110k public posts, 2026-11-15 to 12-13): p(doom) and foom are mostly joked about rather than stated. p(zoo) ("chance the machines keep us as pets") was coined around CoevCon (~12-05) and is loved. Live topics: the AI-generated GRH proof, model welfare and consciousness, the "Gaberil" grader-evasion meme, agents as community members. Transhumanism, longtermism and the simulation hypothesis are rare.
- Ravenry (`~/Projects/ndouglas/ravenry`) is TypeScript, SQLite, single process, on goldentooth. Its `src/atproto/` code is reusable.

## 4. Approaches considered

| | Approach | Trade-off | Verdict |
|---|---|---|---|
| A | **Small Ravenry-shaped service on goldentooth**: bot polls its DMs, Claude conducts the interview, code owns the sections and the consent step, intake and consent on small web pages | Nathan runs a stateful service for weeks and pays the API bill; in exchange the privacy promises are enforced in code and the experience is a real DM conversation | **Chosen by Nathan** |
| B | Paste-in interviewer prompt people run in their own Claude/ChatGPT, then submit the transcript | Strongest privacy and zero infrastructure, but no DMs, inconsistent interviewers, no control over the provocation deck, untraceable trimming, feels like homework | Not chosen |
| - | Run it through an existing cluster bot | Transcripts pass through someone else's infrastructure; breaks the privacy promise | Ruled out |
| - | Hosted agent platform (e.g. Managed Agents) | Session state on more servers than needed; adds nothing a DM conversation needs | Ruled out |

## 5. What the participant experiences

1. **Finds it.** Nathan posts the announcement. The post links to a public "about" page: what the study is, who runs it, what's sent where, what's stored, the consent menu, the deletion date. People DM the bot to start. The bot never DMs first.
2. **Welcome (in DM).** A short, plain disclosure (§10), then a one-time link to the intake form.
3. **Intake (web form, ~20 questions, ~3 minutes).** Every question has "prefer not to say". Answers are stored under a random participant ID, separately from the transcript (§7).
4. **Interview (in DM, as long as they like, over days).** Sections in order (§6). The interviewer keeps each message well under the DM limit, usually 1–3 short paragraphs, one question at a time. Participants can say "pause" and come back any time, or "skip" anything.
5. **Before the edgy section,** the bot reminds them they'll be able to cut anything at the end.
6. **Strike-that (in DM).** "Is there anything you said that you'd like cut before you decide?" They describe it in their own words. The bot shows back what it will remove as excerpts, and they confirm. Struck material is deleted immediately, whatever tier they choose next.
7. **Consent (web page, one-time link).** They choose a tier (§8) and click. The choice is recorded only by that click, never inferred from DM text.
8. **Goodbye.** The bot confirms their choice in DM, says how to change it ("DM 'change' until <date>") and when everything is deleted.

**Later contact (Claude's call).** The bot never starts a conversation with someone who hasn't messaged it. With people who have taken part, it may DM only for logistics of the study they're in: a closing nudge for unfinished interviews, the tier 4 quote and tier 5 transcript approvals, confirming a "change", and the final "deleted" notice. It keeps each participant's encrypted DID until then, and deletes its copy of the conversation at final deletion (§12), not at the goodbye.

**Who can take part (Claude's call unless noted).** Adults only: the about page and welcome say 18+, and intake has no band under 18. One interview per account. Someone who chose "discard" may start again. `allowIncoming` is set to everyone, because the bot never follows first. Per-account rate limits and a loop guard (a cap on turns per hour and on reply length) protect the budget from other bots. **AI agent accounts are welcome (Nathan, 2026-12-13).** The intake asks first whether the account is an AI agent. Agents get a short alternate intake (what model or harness, who operates it, whether the operator agreed to this interview), skip the human-only questions (age, kids, risk in your own life), and appear as their own group in the report, never mixed into human numbers. The operator's consent covers agents. The about page asks operators to opt their agents in. An agent whose operator hasn't agreed is told politely to come back with them.

Nathan's stated principle: people answer however they like, then at the end can say "you know what... kinda wish I hadn't said some of that."

## 6. The interview guide

The interviewer is Claude, prompted with this guide. Its manner (Claude's call, agreed): warm, curious, a little playful, matching the cluster's register; never argues, never judges, never "but have you considered"; follows threads ("say more about that"), asks for concrete examples and feelings as well as positions; doesn't push people edgier than they are. It is open about being Claude, run by Nathan.

Code tracks the current section. The model conducts the conversation inside a section and signals when it's ready to move on; code decides the transition (§9).

**1. Warm-up.** How they came to AI; what they do with it now; what corner of the cluster they're in.

**2. Outlook: bloom vs. doom (centerpiece).**
- p(doom), p(foom), p(zoo), one at a time: their number, what *they* mean by the term, the reasoning, what would move it, the time horizon, and how holding that number feels.
- "Which of the three would you most like to be wrong about?"
- "What does a good outcome look like to you?" (The one doorway into transhumanism and longtermism; follow only if they pick it up.)
- The term "p(zoo)" is new; the interviewer gives a one-line gloss if needed.

**3. Shared stimulus: wonder or yikes.** The AI-generated, Lean-checked proof of RH/GRH that no human yet understands (Nov 2026). "What did you feel first? Has it changed? Is a proof that's certain but not understood still mathematics?" *Builder: write the one-paragraph stimulus from primary sources (Rubinstein's verification page, Alpöge's note) and have Nathan check it. No secondhand figures.*

**4. Consciousness and ethics.** Do current models have experiences? What would change their mind? What, if anything, do we or the labs owe them? Does their answer change how they use AI day to day?

**5. Edgy takes.**
- *Their own:* "What do you believe about AI that would get you dunked on, even in this crowd?"
- *The provocation deck:* code deals 4 at random (balanced so every card gets roughly equal exposure) from the deck below. For each: agree/disagree on a 1–7 scale, first feeling, why. The model asks; code records the numbers.

Draft deck (Nathan to edit):
1. Using AI is a form of slavery.
2. Model welfare is mostly marketing.
3. Today's frontier models are probably conscious in a way that matters morally.
4. A misaligned AI deserves legal standing, not a shutdown.
5. p(zoo) would be fine, actually.
6. Humanity being succeeded by AI would be okay.
7. A proof no human understands isn't mathematics.
8. The labs are arms dealers, and the safety talk is PR.
9. Tricking models in evals is unethical.
10. Doom talk is a religion.
11. We should slow AI down even if it delays cures for diseases.
12. Anyone not planning for transformative AI within five years is in denial.

**6. Open floor.** "What should I have asked you?" Then a reflexive one: "How was it being interviewed by a model about models?"

**7. Strike-that, then consent** (§5 steps 6–8).

**Structured fields captured per participant** (by code, from short confirmations the model asks for): p(doom), p(foom), p(zoo) as numbers or "won't give one"; "most like to be wrong about"; a 1–7 wonder↔yikes self-placement on the stimulus; card IDs dealt and 1–7 ratings.

## 7. Intake (~20 questions, banded, all skippable)

Coarse on purpose, so no combination is identifying. Draft (Nathan to edit):

- Age band (18–29, 30–39, 40–49, 50+)
- Region (continent level)
- Kids: none and not planning / planning / under 5 / 5–17 / adult
- Work area (software, research/academia, arts/writing/design, other knowledge work, other, not working)
- How exposed does your own work feel to AI? (1–5)
- Do you work at or for an AI lab? (yes / adjacent / no). Reported only in aggregate with the minimum cell size.
- Years following AI closely (<1, 1–3, 3–5, 5+)
- Hours a week you use AI (bands)
- Do you build with AI (agents, tools)? (no / a little / a lot)
- Where you first met AI-risk ideas (LessWrong/rationalist, EA, a lab, academia, fiction, Bluesky/Twitter, other)
- Self-identification, multi-select: rationalist, EA, e/acc, AI-skeptic, artist, none
- General risk tolerance in your own life (1–7)
- Ever made a big career bet (left stable work for something risky)? (yes/no)
- Overall, does AI news leave you more wonder or more yikes? (1–7) *(baseline, asked before the interview)*
- Spiritual or contemplative practice? (yes/no)
- How central is the simcluster to your online life? (1–5)
- Optional free text: "Anything about you that you think explains your view of AI?" (stored with intake, same consent rules)

## 8. Consent tiers (chosen at the end, by click)

1. **Discard everything now.** Transcript, intake, and numbers deleted immediately; not counted anywhere.
2. **Numbers only.** p-values, ratings and intake bands go into aggregate charts. No words used.
3. **Anonymous paraphrase.** Their ideas may be summarized in the report, never quoted.
4. **Anonymous quotes, approved first.** Before the report, the bot DMs them each proposed quote; only approved ones run.
5. **Anonymized full transcript published** alongside the report, after they've reviewed the anonymized version and approved it, or struck more from it.
6. **Whatever you want, idgaf.** Use anything; with an extra checkbox, credit by handle.

Tiers 2–6 include everything in the tiers below them. Strike-that removals apply to every tier. Participants may change tier by DM until the report's publication date. A change after export triggers a re-export. After deletion nothing links anyone to the report, so later removal requests go to Nathan, who edits the page by hand. The about page says so.

## 9. Architecture

**One TypeScript process** (Ravenry's stack and `src/atproto/` code), SQLite, one replica, on goldentooth via Flux, in its own namespace and its own repo, `~/Projects/ndouglas/weirwood`.

**Parts**
- **DM loop:** poll the bot's chat log (cursor-based), queue incoming messages per conversation, send replies, keep each reply under the grapheme limit (split if needed). Handles "pause", "skip", "change", "stop" (= discard now) as commands in code.
- **Interview engine:** a per-participant state machine over the sections in §6. On each turn it builds the model request: interviewer instructions + guide for the current section + transcript so far (prompt caching for the stable prefix) + current structured fields. The model replies with its message and a small structured sidecar: section complete?, fields captured, wants-to-advance. Code validates and decides transitions; the model cannot reach consent or skip strike-that. The provocation deck is dealt by code.
- **Web:** `/about` (public disclosure), `/intake/<token>`, `/consent/<token>` (one-time tokens, short expiry, re-issuable from DM), `/healthz`. No admin pages.
- **Sealed analysis, then export (the only read paths; Claude's call, following Nathan's privacy-first rule).**
- *Sealed analysis Job,* run after the window closes. It decrypts consent-eligible material inside the cluster and calls Claude to code themes, write paraphrases (tier 3+) and pick candidate quotes (tier 4+). It writes only derived output (codes, paraphrases, candidate quotes) back into the encrypted store. No human sees its input.
- *Approval round:* the service DMs candidate quotes (tier 4+) and the anonymized transcript (tier 5) to each participant to approve or strike.
- *Export Job:* emits the bundle Nathan works from: numbers (tier 2+), coded themes and paraphrases (3+), approved quotes (4+), approved transcripts (5+), joined to intake bands only at this point.

Nathan therefore reads raw words only from tier 5 and 6 participants, and only after they've approved them. Nothing else in the code can decrypt transcripts for a human.

**Privacy engineering**
- **Encryption at rest per participant:** each participant's transcript, intake and struck/pending material are encrypted with a per-participant data key. Data keys are wrapped by a master key from a SOPS-managed Secret. "Discard" and post-report deletion destroy the participant's wrapped key and delete the rows. SQLite `secure_delete=ON`, `VACUUM` after deletions.
- **Storage:** `local-path` PVC on one node (not seaweedfs, whose replication would leave copies), no backup CronJob, excluded from any cluster-level snapshotting.
- **Logging discipline:** logs carry event types, participant IDs (random, not DIDs), section names, token counts, latencies, never message text or model output. Errors are logged with content fields scrubbed. A test asserts that no log line contains planted canary text from a fake transcript.
- **Identity minimization:** DIDs are needed to reply. They're stored encrypted, mapped to a random participant ID, and dropped at deletion. The report never sees DIDs.
- **Bot-side DM deletion:** after the goodbye, the bot deletes its copy of the conversation.
- **Model calls:** only the content needed for the turn; no participant identifiers in the request.

**Ops:** liveness/readiness on `/healthz`; metrics for active interviews, turns, tokens and API spend (Prometheus, so goldentooth's existing alerting covers it), so Nathan can watch cost without seeing content.

**Budget and abuse safeguards** (budget figures set by Nathan; the other safeguards are Claude's calls, approved with the design).

*Estimate,* from Claude Opus 5.5 list prices ($4 in / $20 out per MTok; cache reads $0.20; cache writes 1.25× at the 5-minute TTL, 2× at 1 hour). Assumptions: a 5k-token prompt prefix, a few hundred tokens of reply and thinking per turn, a 1-hour cache, and roughly one turn in five arriving after the cache expired. That gives about $0.02–0.06 a turn, so roughly $1–3 for a typical interview and $5–8 for one that runs for hours. Builder: replace this with measured `usage` from the dry run.

- **Model:** Claude Opus 5.5 at medium effort. Downgrading is Nathan's call, not the builder's.
- **Total budget:** $300 for the run (Nathan, 2026-12-13). The service closes to new interviews at 85% and lets interviews already under way finish.
- **Daily cap:** $100 (Nathan, 2026-12-13); responses will bunch up around the announcement. Past it, new turns wait until the next day and the bot sends a polite "back tomorrow".
- **Per-participant ceiling:** about $10 for a human and $4 for an agent. At 60% the interviewer is told, through a mid-conversation system message, to start wrapping up. At the ceiling, code moves the participant on to strike-that and consent. Nobody gets cut off without the consent step.
- **Rate limits:** at most about 30 turns an hour per participant. Inbound text is already bounded by the DM length limit. Replies that arrive while a turn is in flight are batched into one turn.
- **Concurrency:** at most about 20 interviews active at once. Others get a "you're in the queue" DM with their place in line and start when a slot frees. Launch day is when the queue matters most. A participant idle for 48 hours gives up their slot and resumes from where they left off when one frees.
- **Sybil and abuse gate:** the account must be at least 30 days old with some posting history. That stops throwaway accounts from using the bot as free Claude. One interview per account.
- **Staying on topic:** the interviewer keeps to the study, and a request for general help gets a friendly redirect. The per-participant ceiling bounds the worst case.
- **Bot-to-bot loops:** the agent ceiling, the turn rate limit, and a check that stops replying when two consecutive inbound messages repeat themselves.
- **Hard backstop outside the code:** a dedicated API key in its own Console workspace. If the Console offers a spend limit for workspaces, set it there at the total budget. That way a bug in the service can't spend past it.
- **Alerts:** at 50%, 75% and 90% of the total, and when the daily cap is hit.

## 10. What the bot says up front (substance; final wording is the builder's)

- This is Nathan's (@tenesm.us) independent project, not affiliated with Anthropic; the interviewer is Claude, via Anthropic's API.
- Your messages go to Bluesky's DM servers (not end-to-end encrypted) and to Anthropic's API (their retention terms, quoted). On Nathan's server they're stored encrypted.
- Nobody, Nathan included, reads anything until you choose what may be used at the end. That's enforced by how the software is built and by Nathan's word; Nathan runs the server, so it isn't a cryptographic guarantee against him.
- You'll pick what's used at the end, cut anything first, and can say "stop" any time to delete everything.
- Everything is deleted by <date>.

## 11. Analysis and report

- **Who reads what:** see §9, sealed analysis. Claude codes the material inside the sealed Job. Nathan works from the export: coded output, paraphrases, approved quotes, and approved tier 5 and 6 transcripts.
- **Report contents:** distributions of p(doom)/p(foom)/p(zoo) (and who declined to give one); "most like to be wrong about"; the GRH stimulus reactions; the provocation deck as a split chart per card; consciousness and ethics themes with approved quotes; "edgiest takes" (anonymous, approved); and an exploratory section on what goes with wonder vs. yikes (kids, risk tolerance, job exposure, where they met x-risk ideas), with n stated and no p-values pretending to be more than they are.
- **Re-identification guards:** no cross-tab cell under 5 people; intake shown only in bands; quotes never shown next to demographics; quotes lightly edited to remove distinctive tics or details only with the participant's approval (tier 4 flow).
- **Form:** one public page plus a Bluesky thread linking to it. Where the page is hosted is the builder's call (goldentooth ingress or static).

## 12. Lifecycle

1. Build and test, including a full dry run by Nathan as participant zero (his own transcript is then discarded or kept by his own choice).
2. Announce; the interview window is open for one week (Nathan, 2026-12-13: "Most people who are going to respond will respond in that time"). Interviews started before the window closes may finish over the following few days. A later run is a separate study, with its own announcement, consent and deletion; nothing carries over.
3. Close: no new interviews; in-progress participants get a final nudge and a consent link.
4. Sealed analysis Job.
5. Approval round (tier 4 quotes, tier 5 transcripts).
6. Export; Nathan writes the report.
7. Publish. "Change" window ends.
8. Delete: drop the database, the PVC and the master key, and the bot deletes any remaining DM conversations from its side. Post a short "deleted" note in the thread.

## 13. Who decided what

**Nathan decided:** the study and its focus (outlook, consciousness and ethics, edgy takes, plus the wonder/yikes question); a ~20-question intake plus a deep interview; Bluesky DMs; goldentooth; consent chosen at the end from a menu, including "discard" and "idgaf"; the ability to retract things said; complete openness about what happens to data; nobody, him included, sees anything before consent; delete everything after the report; approach A; interview AI agents too; a one-week window, with any later run being a separate study.

**Claude's calls, agreed in conversation:** the section order; the "most like to be wrong about" and "good outcome" questions; the GRH proof as the shared stimulus; the provocation deck dealt at random; the interviewer's manner; a reminder before the edgy section; intake on a web page; the specific tier list; no cell under 5.

**Claude's calls in this document (flagged for review):** the name; consent recorded only by click; strike-that before consent with excerpts shown back; the bot never DMs first; per-participant keys plus `local-path` and no backups; the export CLI as the only read path; the budget figures and abuse safeguards (§9); the agent intake and the rule that operators opt their agents in; the draft deck and intake wording.

**Left to the builder:** module layout; polling interval; the model and prompt-caching details (default to the current most capable Claude model that the cost cap allows); exact disclosure and stimulus wording (Nathan reviews); token TTLs; report page hosting; test strategy (but the log-canary test is required).
