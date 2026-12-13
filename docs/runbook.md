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
```

## 1. Accounts and keys

1. Create the bot's Bluesky account (its handle becomes `BOT_HANDLE`).
2. Settings, App Passwords: create one with **direct message access** enabled. Never use the account password.
3. Set the bot's chat declaration so anyone can DM it: `chat.bsky.actor.declaration` record `self` with
   `allowIncoming: "all"` (the app's Settings, Privacy and Security, Allow new messages from: Everyone, does the same).
4. Anthropic Console: create a **dedicated workspace** for this study and an API key in it. Set the workspace
   spend limit to **$300** if the Console offers one. (The app also enforces $300 total / $100 per day itself.)
5. Generate the master key: `openssl rand -base64 32`. It must decode to exactly 32 bytes.
   Losing it makes every stored row unreadable; leaking it defeats the sealing.
6. Put `BOT_APP_PASSWORD`, `ANTHROPIC_API_KEY` and `MASTER_KEY` into a SOPS secret (template:
   `deploy/secret.example.yaml`, Secret name `weirwood`): `sops --encrypt --in-place apps/weirwood/secret.sops.yaml`.
   Do not commit it unencrypted, and do not paste the keys into chat or shell history.

## 2. Add the app to goldentooth gitops

In `~/Projects/goldentooth/gitops`:

1. Create `apps/weirwood/` containing `deploy/*.yaml` (namespace, pvc, configmap, deployment, service,
   servicemonitor, ingress, prometheusrule, kustomization) plus the encrypted `secret.sops.yaml` (add it to
   the kustomization's `resources`) and `deploy/flux/image-automation.yaml`. Leave `deploy/jobs/` out.
2. Copy `deploy/flux/weirwood.yaml` to `apps/weirwood.yaml` and add `weirwood.yaml` to `apps/kustomization.yaml`.
3. Edit `configmap.yaml`: `PUBLIC_URL`, `BOT_HANDLE`, the dates (see step 5), `DELETE_BY`. Edit the route's
   hostname to match `PUBLIC_URL` (and add the DNS record the way other apps do). Every `REPLACE` value makes
   the service refuse to start on purpose.
4. The PrometheusRule lives in the `monitoring` namespace and must keep the label
   `release: monitoring-kube-prometheus-stack`, or it is silently never loaded.
5. CI: `.github/workflows/image.yml` pushes `ghcr.io/ndouglas/weirwood:<run>-<sha>` (amd64 and arm64) on every
   push to `main`; the ImagePolicy rolls the Deployment forward. If the package is private, add
   `ghcr-pull-secret` to the ImageRepository and the Deployment as newcombot does.
6. **Confirm no backup covers the namespace.** The point is that nothing outlives the purge.
   - the PVC is `local-path` and there is no backup CronJob in `deploy/`;
   - `grep -rn weirwood ~/Projects/goldentooth/gitops` shows no backup job, Velero Schedule or snapshot class that selects it;
   - `kubectl get schedules.velero.io,volumesnapshots,cronjobs -A` (ignore "no resource type" errors) shows nothing
     that includes `weirwood`, and the SeaweedFS metadata backup does not touch it.
7. After Flux reconciles: `kubectl -n weirwood get pods` shows the pod crash-looping on config until step 5 is done; that is expected.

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
  - the kids question is single-choice;
  - "None of these" can be selected together with other options in the multi-select questions;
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
3. **Interview schema smoke test.** `kubectl -n weirwood logs deploy/weirwood | grep -E '"event":"(turn_sent|turn_failed|chat_error|persist_failed)"'`.
   Every participant turn must produce `turn_sent`. Any `turn_failed` with `"code":400` means the API rejected the
   request or the structured-output schema; `401`/`403` is the key or workspace; `429`/`5xx` is transient. A
   participant-visible `modelGlitch` or `modelRefusal` reply is the user-facing symptom. Only the error class and code are logged.
4. After `GRACE_ENDS` passes (wait it out), scale to 0 and run analysis (same commands as step 6):
   `kubectl -n $NS scale deploy/weirwood --replicas=0`, wait for the pod to be gone, `runjob analyze`, then
   `kubectl -n $NS logs job/<name>`. **Analysis schema smoke test:** expect `analysis_done` for your row and an
   `analysis_run` summary with `failed: 0`. `analysis_failed` with `"code":400` is a schema rejection; stop and fix it before launch.
5. Measure cost: scale up again and `port-forward` to the metrics port. `spend_usd_total` divided by `turns_total`
   is the measured cost per turn (plus the analysis share); compare it with the spec's estimate. If it is well above, the
   $300 / 20-slot plan needs revisiting before launch.
6. Clean up participant zero without wiping the spend ledger: DM the bot `stop` and confirm. (Do **not** run `purge`
   for this: it deletes the whole database, including the ledger, so the real run would start with a false $0.) Check the
   discard: `turns_total` stays, `active_interviews` drops, `discards_total` increments.
7. Restore the real dates in `configmap.yaml` (step 5), push, and wait for the pod to restart.

## 5. Launch

1. In `configmap.yaml` set the real week: `WINDOW_OPENS`, `WINDOW_CLOSES` (one week later), `GRACE_ENDS`
   (default is `WINDOW_CLOSES` + 4 days), `DELETE_BY`, and a correct `PUBLIC_URL`. ISO 8601 with the New York offset.
   Leave `PUBLISHED_AT` empty.
2. Push; check `kubectl -n weirwood get pods` is Ready and `https://<PUBLIC_URL>/about` loads with the right dates.
   `https://<PUBLIC_URL>/metrics` must be 404.
3. Check alerts are loaded: the four `Weirwood*` rules are listed in Prometheus (Alerts page).
4. Post the announcement with the bot's handle. DMs before `WINDOW_OPENS` get `notOpenYet`.

During the window, watch `active_interviews`, `queued_interviews`, `spend_usd_total` and `spend_usd_today`. New interviews
close on their own at 85% of the budget. Alerts fire at $150, $225, $270 total and $100 in a day.

## 6. Close

Wait until **`GRACE_ENDS` + 3 days** (the unconsented-discard cutoff has then passed). Analysis only runs after `GRACE_ENDS`.

```sh
# 1. Stop serve. Wait for the pod to be gone: only then is the database quiescent.
kubectl -n $NS scale deploy/weirwood --replicas=0
kubectl -n $NS wait --for=delete pod -l app=weirwood --timeout=120s
```

A graceful stop clears serve's heartbeat. If the pod was killed hard (OOM, node loss), the heartbeat can look fresh for up to
2 minutes and `analyze` and `purge` refuse (exit 1, "serve is running", nothing changed); wait 2 minutes and re-run.

```sh
# 2. Sealed analysis (spends API money; stops at the daily cap or total minus $2).
J=$(runjob analyze)            # prints job.batch/weirwood-analyze-xxxxx
kubectl -n $NS wait --for=condition=complete --timeout=6h $J
kubectl -n $NS logs $J         # expect analysis_run with failed 0
```

If `analysis_run` shows `capped: true` or `remaining` above 0, the daily cap stopped it: delete the Job
(`kubectl -n $NS delete $J`) and run `analyze` again after 00:00 America/New_York. Failed participants are retried at most 3 times.

```sh
# 3. Serve back up (it drains the outbox that approve-round fills).
kubectl -n $NS scale deploy/weirwood --replicas=1
kubectl -n $NS rollout status deploy/weirwood

# 4. Queue quote/transcript approval requests. Needs serve up; serve sends them.
J=$(runjob approve-round)
kubectl -n $NS wait --for=condition=complete --timeout=15m $J
kubectl -n $NS logs $J         # approval_round with sent and failed counts
```

5. Wait **3 days** for participants to approve or decline (the web pages at `/approve/<token>`).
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
by hand in step 8. Later consent changes mark `reexport_needed`; export again if so.

## 7. Write and publish the report

1. Write the report from the bundle. Crosstab cells under 5 are shown as `<5`; keep that rule, quote only what
   `quotes[]` and `transcripts[]` contain, and list credits only from `credits[]`.
2. Publish it. Then set `PUBLISHED_AT` (ISO date) in `configmap.yaml` and push. From that moment a DM of `change` is
   refused with the hand-edit note.

## 8. Purge

Do this by `DELETE_BY` (shown to every participant).

```sh
# 1. Scale to 0 first; purge refuses while serve's heartbeat is fresh.
kubectl -n $NS scale deploy/weirwood --replicas=0
kubectl -n $NS wait --for=delete pod -l app=weirwood --timeout=120s
kubectl -n $NS delete job -l weirwood-job=export --ignore-not-found   # frees the PVC if the export Job is still idling

# 2. Leave every DM, delete every row and the database files.
J=$(runjob purge)
kubectl -n $NS wait --for=condition=complete --timeout=30m $J || kubectl -n $NS logs $J
kubectl -n $NS logs $J         # expect purged
```

If purge exits 1 with a **leave failure** (the log shows `leaveFailed`; stderr says some DMs could not be left), nothing
is lost: run the recovery job, then purge again.

```sh
J=$(runjob leave-all)          # leaves every DM Bluesky lists for the bot; needs no database
kubectl -n $NS wait --for=condition=complete --timeout=30m $J
kubectl -n $NS logs $J         # left_all with leaveFailed 0
J=$(runjob purge)              # repeat as above
```

If purge says it could not log in or list DMs (`purge_aborted`), fix the credentials (is the app password still valid?)
and retry; nothing was changed.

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
