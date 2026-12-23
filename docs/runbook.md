# Weirwood runbook

Everything here runs from a checkout of this repo and a `kubectl` pointed at goldentooth. Manifests are
in `deploy/`. Jobs (`deploy/jobs/`) are not applied by Flux; you create them by hand, so they run when
you say so.

Logs are content-free by design: JSON events with counts, tags and error class/code only. Do not look in
logs for what a participant said, what the model replied, or why a call failed beyond its HTTP status.
`/metrics` is cluster-internal only (metrics port 9464, scraped by the ServiceMonitor, never routed);
the public app answers 404 for it. To look at it by hand:
`kubectl -n weirwood port-forward deploy/weirwood 9464:9464`, then `curl localhost:9464/metrics`.

Shell variables used below:

```sh
cd <this repo>
NS=weirwood
# The Deployment's current image, so Jobs run the exact build that serve runs.
img() { kubectl -n $NS get deploy weirwood -o jsonpath='{.spec.template.spec.containers[0].image}'; }
# Create a Job from deploy/jobs/<name>.yaml and print its name.
runjob() { sed "s#IMAGE_PLACEHOLDER#$(img)#" deploy/jobs/$1.yaml | kubectl create -f - -o name; }
# Wait until a Job has succeeded OR failed (kubectl wait --for=condition=complete would hang on failure).
# Prints the outcome; the Job's exit status is also in its logs.
waitjob() {
  until [ -n "$(kubectl -n $NS get $1 -o jsonpath='{.status.succeeded}{.status.failed}')" ]; do sleep 10; done
  kubectl -n $NS get $1 -o jsonpath='succeeded={.status.succeeded} failed={.status.failed}{"\n"}'
}
```

The cluster counters in `/metrics` (`turns_total`, `participants_started_total`, `discards_total`, consent counts) are
in memory and reset to 0 whenever the pod restarts or is scaled. `spend_usd_total`, `spend_usd_today`,
`active_interviews`, `queued_interviews` and `reexport_needed` come from the database and survive restarts.
`last_tick_success_timestamp_seconds` is when the DM loop last finished a tick with a good poll (0 until the first one
after a start); the `WeirwoodLoopStalled` alert fires when it is more than 10 minutes old.

## 1. Accounts and keys

1. Create the bot's Bluesky account (its handle becomes `BOT_HANDLE`).
2. Settings, App Passwords: create one with **direct message access** enabled. Never use the account password.
3. Set the bot's chat declaration so anyone can DM it: `chat.bsky.actor.declaration` record `self` with
   `allowIncoming: "all"` (the app's Settings, Privacy and Security, Allow new messages from: Everyone, does the same).
4. Anthropic Console: create a **dedicated workspace** for this study and an API key in it. Set the workspace
   spend limit to **$300** if the Console offers one. The app keeps its own ledger: interviews make no more model calls
   once total spend reaches **$270** (in-progress interviews go straight to strike and then consent), new interviews close
   at $255, analysis stops at **$298** ($300 less a $2 reserve for one in-flight call), and every kind stops for the day at
   $100. These are the app's limits, checked before each call, not a hard API limit: the workspace limit is the backstop.
5. Generate the master key: `openssl rand -base64 32`. It must decode to exactly 32 bytes.
   Losing it makes every stored row unreadable; leaking it defeats the sealing.
6. Put `BOT_APP_PASSWORD`, `ANTHROPIC_API_KEY` and `MASTER_KEY` into a SOPS secret (template:
   `deploy/secret.example.yaml`, Secret name `weirwood`): `sops --encrypt --in-place apps/weirwood/secret.sops.yaml`.
   Do not commit it unencrypted, and do not paste the keys into chat or shell history.

## 2. Add the app to goldentooth gitops

In `~/Projects/goldentooth/gitops`:

1. Create `apps/weirwood/` containing `deploy/*.yaml` (namespace, pvc, configmap, deployment, service,
   servicemonitor, httproute, prometheusrule, backup, kustomization) plus the encrypted `secret.sops.yaml` and `backup-secret.sops.yaml` (add them to
   the kustomization's `resources`) and `deploy/flux/image-automation.yaml`. Leave `deploy/jobs/` out.
2. Copy `deploy/flux/weirwood.yaml` to `apps/weirwood.yaml` and add `weirwood.yaml` to `apps/kustomization.yaml`.
3. Edit `configmap.yaml`: `PUBLIC_URL`, `BOT_HANDLE`, the dates (see step 5), `DELETE_BY`. Edit the route's
   hostname to match `PUBLIC_URL` (and add the DNS record the way other apps do). Every `REPLACE` value makes
   the service refuse to start on purpose.
4. The PrometheusRule lives in the `monitoring` namespace and must keep the label
   `release: monitoring-kube-prometheus-stack`, or it is silently never loaded.
5. CI: `.github/workflows/image.yml` pushes `ghcr.io/ndouglas/weirwood:<run>-<sha>` (amd64 and arm64) on every
   push to `main`; the ImagePolicy rolls the Deployment forward. GHCR packages start private, so the ImageRepository
   (`flux-system`), the Deployment and every Job already reference a pull secret named `ghcr-pull-secret`. Create it in
   both the `flux-system` and `weirwood` namespaces the way newcombot does (check: `kubectl -n weirwood get secret
   ghcr-pull-secret` and `kubectl -n flux-system get secret ghcr-pull-secret`). If you make the package public instead,
   the references are harmless.
6. **Backups.** `deploy/backup.yaml` snapshots the database every 6 hours to the cluster's own SeaweedFS S3
   (bucket `weirwood-backup`) and deletes each snapshot after 42 hours, so none is older than 2 days. Participants are
   told exactly this (welcome, stop confirmation, /about): change the schedule or retention only together with that copy.
   - The snapshots are the encrypted database: unreadable without `MASTER_KEY`, which lives only in the SOPS secret.
   - Nothing leaves the cluster. SeaweedFS's nightly AWS backup (`infrastructure/seaweedfs/meta-backup-*`) copies only
     filer metadata (file names, chunk locations), never contents. SeaweedFS stores each chunk on two volume servers,
     which is what survives a dead Pi or disk.
   - Credentials: Secret `weirwood-backup-credentials` (`SEAWEEDFS_ACCESS_KEY`, `SEAWEEDFS_SECRET_KEY`), SOPS-encrypted in
     gitops, the same key pair as newcombot's backup.
   - Check it after the first run: `kubectl -n weirwood logs job/<latest weirwood-backup job>` shows `backup_done … kept=N`.
     The job fails on purpose until the database exists (before the first DM).
   - Confirm nothing **else** backs up the namespace: no Velero Schedule, VolumeSnapshot or other CronJob selects it
     (`kubectl get schedules.velero.io,volumesnapshots,cronjobs -A`, ignore "no resource type" errors).

### Restore after losing the node or its disk

The PVC is `local-path`, tied to one node. If that node or disk dies, the pod cannot start anywhere else.

```sh
kubectl -n $NS annotate deploy/weirwood kustomize.toolkit.fluxcd.io/reconcile=disabled --overwrite   # Flux would scale it back up
kubectl -n $NS scale deploy/weirwood --replicas=0
kubectl -n $NS delete pvc weirwood-data            # the dead node's PV goes with it; Flux recreates the PVC
flux reconcile kustomization apps --with-source    # or wait for Flux
J=$(kubectl create -f deploy/jobs/restore-backup.yaml -o name); waitjob $J; kubectl -n $NS logs $J   # "restored weirwood-<time>.sqlite"
kubectl -n $NS annotate deploy/weirwood kustomize.toolkit.fluxcd.io/reconcile-
kubectl -n $NS scale deploy/weirwood --replicas=1
```

What a restore costs, worst case 6 hours of the study:
- Messages since the snapshot are read again from Bluesky (the DM cursor is in the database), so some replies may repeat.
- **Anyone who said "stop" after the snapshot is back in the database.** The bot already left their DM, so nothing more
  happens to them, but their data now outlives their "stop". The pod's logs record each discard by `pidTag` only, and
  logs from a dead node may be gone. If you cannot rule this out, tell the affected window honestly in the report
  and keep the purge date; there is no tool to re-discard by tag.

## 3. Content review (Nathan)

The model's behavior and every word participants see come from these. Read each one fully before the dry run.

- `src/guide/interviewer.md`: the interviewer's system prompt.
- `src/guide/stimulus.md`: the stimulus paragraph sent verbatim (comments stripped).
- `src/analysis/coding.md`: the analysis coding scheme.
- `src/guide/copy.ts`: every canned DM, including the strings added during the build: `loopPaused`,
  `notOpenYet`, `closedBeforeStart`, `wrappingUp`, `unconsentedDiscarded`, `strikeLimit`, and the engine's six
  (`changeAfterPublish`, `approvalRequest`, `stopConfirm`, `stopDone`, `pauseAck`, `skipAck`).
- `src/guide/deck.ts`: the `CARDS` deck.
- Intake questions (`INTAKE_HUMAN` and `INTAKE_AGENT` in `src/guide/guide.ts`, shown by `src/web/pages.ts`):
  - the forms have no free-text questions (every answer is a fixed option);
  - the kids and identity questions are multi-select; their exclusive options (the two "None…" kids answers,
    "None of these") and "Prefer not to say" can't be combined with anything else (the server rejects it);
  - `is_agent` and `operator_consent` are required (the form does not submit without them).

Changes to any of these need a new image (push to `main`, wait for Flux) before the dry run.

## 4. Dry run (Nathan as participant zero)

Goal: run one interview end to end on the real stack, and exercise the two structured-output schemas against
the live API for the first time (the interview model's sidecar and the analysis model's coded output have
never hit the live API).

1. Temporarily set the window in `configmap.yaml` so it is open now and the grace period ends soon:
   `WINDOW_OPENS` a few minutes ago, `WINDOW_CLOSES` and `GRACE_ENDS` about an hour or two ahead. Push; wait for the pod
   (`kubectl -n weirwood rollout status deploy/weirwood`, `kubectl -n weirwood get pods`).
2. From your own Bluesky account (30 days old, 10 or more posts), DM the bot. Open the intake link, answer, and do the whole
   interview including strike and consent. Choose `paraphrase` or higher (a `discard` leaves nothing to analyze).
   Dry-run spend counts toward the $300 total and the $100 daily cap: it is real money and stays in the ledger.
3. **Before any restart or scale-down**, `kubectl -n weirwood port-forward deploy/weirwood 9464:9464` and record from
   `curl localhost:9464/metrics`: `turns_total`, `participants_started_total`, `spend_usd_total`, `active_interviews`.
   `turns_total` and the other `_total` counters are in memory and reset to 0 on any restart or scale; do the cost
   measurement inside this one pod's lifetime. Cross-check by counting `turn_sent` lines in the same pod's logs.
4. **Interview schema smoke test.** `kubectl -n weirwood logs deploy/weirwood | grep -E '"event":"(turn_sent|turn_failed|chat_error|persist_failed)"'`.
   Every participant turn must produce `turn_sent`. Any `turn_failed` with `"code":400` means the API rejected the
   request or the structured-output schema; `401`/`403` is the key or workspace; `429`/`5xx` is transient. A
   participant-visible `modelGlitch` or `modelRefusal` reply is the user-facing symptom. Only the error class and code are logged.
5. **Cost per turn, measured before analysis:** (`spend_usd_total` from step 3) divided by (`turns_total` from step 3), compared
   with the spec's estimate. `spend_usd_total` includes analysis spend once `analyze` has run, so do not measure after it.
   If it is well above the estimate, the $300 / 20-slot plan needs revisiting before launch.
6. After `GRACE_ENDS` passes, scale to 0 and run analysis (commands as in step 6 below):
   annotate the Deployment `kustomize.toolkit.fluxcd.io/reconcile=disabled` (else Flux scales it back up), `kubectl -n $NS scale deploy/weirwood --replicas=0`, wait for the pod to be gone, `J=$(runjob analyze); waitjob $J`,
   `kubectl -n $NS logs $J`. **Analysis schema smoke test:** expect `analysis_done` for your row and an `analysis_run`
   summary with `failed: 0`. `analysis_failed` with `"code":400` is a schema rejection; stop and fix it before launch.
7. Clean up participant zero without wiping the spend ledger: scale serve back up, DM the bot `stop` and confirm. (Do **not**
   run `purge` for this: it deletes the whole database, including the ledger, so the real run would start with a false $0.)
   Check the discard: `active_interviews` is 0 (it comes from the database), and the DM thread is gone from your Bluesky
   chat list (the bot leaves it). The in-memory `discards_total` is only meaningful in the same pod lifetime.
8. Restore the real dates in `configmap.yaml` (step 5), push, and wait for the pod to restart.

## 5. Launch

1. In `configmap.yaml` set the real week: `WINDOW_OPENS`, `WINDOW_CLOSES` (one week later), `GRACE_ENDS`
   (default is `WINDOW_CLOSES` + 4 days), `DELETE_BY`, and a correct `PUBLIC_URL`. ISO 8601 with the New York offset.
   Leave `PUBLISHED_AT` empty.
2. Push; check `kubectl -n weirwood get pods` is Ready and `https://<PUBLIC_URL>/about` loads with the right dates.
   `https://<PUBLIC_URL>/metrics` must be 404.
3. Check alerts are loaded: the eight `Weirwood*` rules are listed in Prometheus (Alerts page).
4. Post the announcement with the bot's handle. DMs before `WINDOW_OPENS` get `notOpenYet`.

During the window, watch `active_interviews`, `queued_interviews`, `spend_usd_total` and `spend_usd_today`. New interviews
close on their own at 85% of the budget ($255); at $270 interviews make no more model calls (R23). Alerts fire at $150,
$225, $270 total and $100 in a day, and when the DM loop stalls for over 10 minutes (`WeirwoodLoopStalled`).

While the window is open, the hourly lifecycle pass sends one reminder (`reminder`, or `reminderIntake` for someone who
never filled in intake) to each participant quiet for 24 hours in intake or warm-up through open floor, and logs
`participant_reminded`. It never repeats, and it skips strike, consent, the queued, and anyone with a message waiting.
Each finished part also gets a code-sent progress line (`progress`): "✓ Part N of 6 done. Next: …".

### More (or fewer) interviews at once

Twenty run at once by default; the rest wait in line. If twenty are running smoothly (no `turn_failed`, no
`chat_error` bursts), raise it without a restart:

```sh
kubectl -n $NS exec deploy/weirwood -c weirwood -- sh -c 'echo 30 > /data/MAX_ACTIVE'   # takes effect next tick
kubectl -n $NS exec deploy/weirwood -c weirwood -- rm /data/MAX_ACTIVE                  # back to 20
```

`max_active` in `/metrics` shows what is in force. A value that isn't a whole number from 1 to 200 is ignored (20).
Raising it promotes people from the line on the next tick; lowering it never evicts anyone, it only stops admitting
until the count drops below it. The unknowns above 20 are the Anthropic rate limit and Bluesky's DM rate limit for one
account: raise in steps and drop back if errors appear. `WeirwoodQueueing` (ntfy) fires when the line has stood for 10
minutes, which is the cue to consider this.

### Letting someone past the account gate (or in after the close)

Put their DID (not handle), one per line, in `ALLOW` next to the database. It skips the age and post-count check and
the window's close (logged `late_allowed`); the opening, a pause and the budget still apply. It's read on every arrival, so no restart is needed, but a refusal in the
last hour is remembered in memory, so restart the pod if they were just refused. Logs `gate_allowed`. Delete the file
once they're in.

    kubectl -n weirwood exec deploy/weirwood -c weirwood -- sh -c 'echo did:plc:... >> /data/ALLOW'
    kubectl -n weirwood exec deploy/weirwood -c weirwood -- rm /data/ALLOW

### Emergency brake: pause new interviews

If the wrong crowd arrives (a hostile quote-post, a flood of bad-faith DMs), stop new interviews without touching anyone
already in one:

```sh
kubectl -n $NS exec deploy/weirwood -c weirwood -- touch /data/PAUSE_NEW   # pause
kubectl -n $NS exec deploy/weirwood -c weirwood -- rm /data/PAUSE_NEW      # resume
```

It takes effect on the next DM (no restart; the file lives on the volume, so it survives restarts too). While paused,
a new sender gets `COPY.paused` ("paused for a little while, DM me again later"), nothing is stored, and the
`refused_paused` event is logged; `intake_paused` in `/metrics` is 1. Anyone already in an interview, or already past
intake and waiting in the queue, carries on. A refused sender who writes again after the pause lifts is welcomed.
`WeirwoodPaused` (ntfy) reminds you if the pause is still on after 6 hours.

Faster still, and needing no cluster access: from the bot account in the Bluesky app, block the worst accounts (or
subscribe the bot to a behaviour-based block list; blocked accounts can't DM it at all), or set "Allow new messages
from" to "No one". Prefer block lists aimed at harassment over ones aimed at opinions about AI: those would remove the
"yikes" end of the sample. Scaling to 0 stops everything, good-faith interviews included; use it only as a last resort.

## 6. Close

Wait until **`GRACE_ENDS` + 3 days + 1 hour**. Serve's hourly lifecycle pass is what discards participants who never chose a
consent tier (the `unconsented_discard` event), so it must have run after the 3-day cutoff **before** you scale serve down.
Analysis only runs after `GRACE_ENDS`. Confirm first, with serve still up:

```sh
kubectl -n $NS logs deploy/weirwood --since=2h | grep -c unconsented_discard   # events appear only if there were any to discard
kubectl -n $NS port-forward deploy/weirwood 9464:9464 &   # then:
curl -s localhost:9464/metrics | grep -E '^(active|queued)_interviews'          # both must be 0
```

If either is not 0, or you are unsure the pass ran after the cutoff, force one: `kubectl -n $NS rollout restart deploy/weirwood`
(serve runs a lifecycle pass on start), wait for it to be Ready, and re-check. Only then continue.

```sh
# 1. Stop serve. Wait for the pod to be gone: only then is the database quiescent.
# gitops pins replicas: 1, so first tell Flux to leave the Deployment alone or it scales serve back up.
kubectl -n $NS annotate deploy/weirwood kustomize.toolkit.fluxcd.io/reconcile=disabled --overwrite
kubectl -n $NS scale deploy/weirwood --replicas=0
kubectl -n $NS wait --for=delete pod -l app=weirwood --timeout=120s
```

A graceful stop clears serve's heartbeat. Only `serve` (at start) and `purge` check the heartbeat; `analyze` does not, so scaling to 0
first is a convention that keeps one writer, not a guard. If the pod was killed hard (OOM, node loss), the heartbeat can look
fresh for up to 2 minutes and `purge` (and a new `serve`) refuse (exit 1, "serve is running", nothing changed); wait 2 minutes and re-run.

```sh
# 2. Sealed analysis (spends API money; stops at the daily cap or total minus $2).
J=$(runjob analyze)            # prints job.batch/weirwood-analyze-xxxxx
waitjob $J
kubectl -n $NS logs $J         # expect analysis_run with failed 0
```

If the Job failed with "analysis stopped at the spend cap" (and `analysis_run` shows `capped: true`), a cap stopped it before
every participant was coded. If `spend_usd_today` is at $100, it was the daily cap: delete the Job (`kubectl -n $NS delete $J`)
and run `analyze` again after 00:00 America/New_York. If `spend_usd_total` is at or above $298, it was the total cap: the
remaining participants stay uncoded (the export lists them as `uncoded`); do not raise the cap without deciding to spend
past $300. `remaining` above 0 with `capped: false` is participants skipped or failed this run; they are retried at most 3 times.

```sh
# 3. Serve back up (it drains the outbox that approve-round fills), and hand the Deployment back to Flux.
kubectl -n $NS annotate deploy/weirwood kustomize.toolkit.fluxcd.io/reconcile-
kubectl -n $NS scale deploy/weirwood --replicas=1
kubectl -n $NS rollout status deploy/weirwood

# 4. Queue quote/transcript approval requests. Needs serve up; serve sends them.
J=$(runjob approve-round)
waitjob $J
kubectl -n $NS logs $J         # approval_round with sent and failed counts
```

5. Wait **a week** for participants to approve or decline (the web pages at `/approve/<token>`). Nearly every quote and
   transcript depends on this step, so don't run `approve-round` into a holiday (for the first round: not before Jan 2).
   The page also shows each person the coder's note to them and asks "Did we get you right?"; "not really" withholds
   their paraphrases, consciousness note and reading. The export's `meta.readingCheck` has the totals; report them.
6. Export (works with serve up or down). The Job writes `/data/export/bundle.json`, then idles 30 minutes so you can copy it:

```sh
J=$(runjob export)
kubectl -n $NS wait --for=condition=ready pod -l weirwood-job=export --timeout=5m
kubectl -n $NS logs $J         # export_written
POD=$(kubectl -n $NS get pod -l weirwood-job=export -o name | head -1)
kubectl -n $NS cp ${POD#pod/}:/data/export/bundle.json ./weirwood-bundle.json
kubectl -n $NS delete $J
```

The bundle contains approved quotes and transcripts: keep it somewhere private, and remember it is a copy you must delete
by hand in step 8.

Later consent changes, discards and tier changes mark `reexport_needed` (the `reexport_flagged` log event, the
`reexport_needed` gauge and the `WeirwoodReexportNeeded` alert). A tier change also clears that participant's derived
(analysis) row. So if it is set:

1. Re-run `analyze` (step 2; serve down) so the cleared row is coded again at the new tier, then `approve-round` (step 4;
   serve up) if the new tier needs quote or transcript approval, and wait for the answer.
2. Export again (step 6). The export clears `reexport_needed`.

## 7. Write and publish the report

0. **Before publishing, check the export is current:** `curl -s localhost:9464/metrics | grep '^reexport_needed'` (with
   the port-forward from section 6) must be `reexport_needed 0`, and the `WeirwoodReexportNeeded` alert must not be
   firing. If it is 1, go back to section 6's re-export steps first.
1. Write the report from the bundle. Crosstab cells under 5 are shown as `<5`; keep that rule, quote only what
   `quotes[]` and `transcripts[]` contain, and list credits only from `credits[]`.
2. Publish it. Then set `PUBLISHED_AT` (ISO date) in `configmap.yaml` and push. From that moment a DM of `change` is
   refused with the hand-edit note.

## 8. Purge

Do this by `DELETE_BY` (shown to every participant).

```sh
# 1. Scale to 0 first; purge refuses while serve's heartbeat is fresh. Stop Flux scaling it back up (after the purge,
#    remove apps/weirwood from gitops for good).
kubectl -n $NS annotate deploy/weirwood kustomize.toolkit.fluxcd.io/reconcile=disabled --overwrite
kubectl -n $NS scale deploy/weirwood --replicas=0
kubectl -n $NS wait --for=delete pod -l app=weirwood --timeout=120s
kubectl -n $NS delete job -l weirwood-job=export --ignore-not-found   # frees the PVC if the export Job is still idling

# 2. Leave every DM, delete every row and the database files.
J=$(runjob purge)
waitjob $J
kubectl -n $NS logs $J         # expect purged
```

If purge exits 1 with a **leave failure** (the log shows `leaveFailed`; stderr says some DMs could not be left), nothing
is lost: run the recovery job, then purge again.

```sh
J=$(runjob leave-all)          # leaves every DM Bluesky lists for the bot; needs no database
waitjob $J
kubectl -n $NS logs $J         # left_all with leaveFailed 0
J=$(runjob purge)              # repeat as above
```

If purge says it could not log in or list DMs (`purge_aborted`), fix the credentials (is the app password still valid?)
and retry; nothing was changed.

Then delete the backups (purge does not touch them):

```sh
kubectl -n $NS patch cronjob weirwood-backup -p '{"spec":{"suspend":true}}'
J=$(kubectl create -f deploy/jobs/purge-backups.yaml -o name); waitjob $J
kubectl -n $NS logs $J         # expect backups_left=0
```

SeaweedFS reclaims deleted chunks from its volume files at its next vacuum, not immediately. Until then they are
encrypted database pages, unreadable once `MASTER_KEY` is destroyed (step 4 below).

Then remove what purge does not delete:

1. The PVC and namespace: remove `apps/weirwood` and `apps/weirwood.yaml` (and the image automation) from goldentooth
   gitops and let Flux prune, or `kubectl delete ns weirwood`. The `local-path` directory on the node goes with the PVC;
   confirm with `kubectl get pv | grep weirwood` (nothing). The export bundle on the PVC goes with it.
2. The PrometheusRule in `monitoring` (pruned by Flux with the app; otherwise `kubectl -n monitoring delete prometheusrule weirwood-spend`).
3. **Every copy of the export bundle**: your local `weirwood-bundle.json`, anything you `kubectl cp`'d elsewhere, backups
   of your laptop folder, and any attachments or drafts that include quotes or transcripts beyond what the published report contains.
4. **`MASTER_KEY`** and the other secrets in SOPS (`apps/weirwood/secret.sops.yaml`; also from git history if feasible),
   and from any password manager or scratch file you used.
5. **Revoke the Anthropic API key** (and delete the workspace) and **delete the bot's app password** (or delete the bot account).
6. Post the "deleted" note announcing that everything was deleted on or before `DELETE_BY`.
