# @nyabase/inspector

Container inspection: decides what runs in workloads (mesh VPNs, tunnels,
proxies, miners, …) from read-only observations. Design: the doc
"nyabase 容器巡查系统设计" (sections referenced below in brackets).

## Pieces and contracts

| Piece | Where | Contract |
| --- | --- | --- |
| Sensor (Rust, read-only, per host) | `tools/sensor` | emits `InspectionSnapshot` (`@nyabase/common`, `protocol/inspection-observation.ts`); `fetch` re-reads executables through `/proc/<pid>/exe` |
| Static extractor (Python, sandboxed) | `tools/analyzer` image `nyabase-analyzer` | `src/analyzers/contract.ts` batch JSON in/out → `BinaryFacts` |
| Knowledge base seed | `kb/` | `src/kb/format.ts` |
| Pipeline (facts → evidence → findings) | `src/pipeline/` | `src/model/*.ts` |
| Model investigation | `src/llm/` | `src/llm/contract.ts` |

Rules of thumb (they come from the design and the repo's AGENTS.md):

- The sensor only reads. It never enters a workload's mount namespace,
  never resolves paths inside a workload root, never executes workload
  binaries, never collects `environ`, and redacts secrets in argv.
- Extractors produce facts, signatures in the knowledge base produce
  evidence. Knowledge lives in `kb/`, not in code.
- Evidence from the model is `weak` at most and never lowers other evidence. It is not independent
  (it reads the same facts the rules read): it neither combines with another weak piece into
  `strong` nor counts as a second source.
- **Allowed explanations need identity, not names.** Process names, paths, argv, Go module paths and
  traffic are all chosen by the workload's user, so evidence for an allowed category (devtools,
  tracking, sources; grey categories excepted, they never void anything) is above `weak` only when it
  comes from content identity: an adjudicated sha256 (source `human`, or `kb` from an image
  verdict, see the verdict store). Enforced twice: `kb-check` rejects any signature whose category
  (directly or via family) is allowed and whose grade is above `weak` (those signatures stay, as
  weak context and for ranking), and fusion (`pipeline/fuse.ts`) caps allowed-category evidence that
  is not identity backed at `weak`, never combines weak pieces of an allowed category into `strong`,
  and only lets identity-backed `strong`+ allowed evidence void other categories' weak evidence.
  Endpoint intelligence (a domain the user connected to) is weak too.
- Pilot data (snapshots, artifacts, reports) holds users' command lines:
  it lives only under the git-ignored `.local/inspector/`, never in the repo.
- The model gateway credentials are read from an env file path given on the
  command line (`.local/inspector/litellm.env`); never commit or log them.
- Source size limits apply (800 lines a file, 150 a function).
- Signature input is hostile (argv up to 4096 B, on a single thread): `kb-check` times every `matches('…')`
  regex and every process signature against generated adversarial strings and fails above 50 ms
  (`src/kb/hostile.ts`); write linear patterns or use a CEL helper (`ncPipeRelay`, `sshOpts`, `autosshOpts`).
  The service may run the pipeline through `runPipelineBounded` (worker thread with a deadline).
  The model's `binary_strings` tool takes a literal, case-insensitive substring, never a regex.
- A signature naming both a family and a category must agree with the family's category (kb-check).

## Binary verdict store (the content-addressed KB)

Each binary is adjudicated once, by sha256, and never re-checked. JSONL, one verdict per line
(`src/kb/verdicts.ts`): `{ sha256, category (KB id or "benign"), family, by, producer, explainsProcess, note, at }`.
`by` is `human` (producer = person), `image` (the binary is in a platform image's rootfs manifest;
producer = image id) or `model` (a suggestion; producer = model name). A later line overrides an
earlier one for the same sha256, except that human beats image beats model whatever the order.

`explainsProcess` **defaults to false**. It is true only for fixed-function binaries whose behaviour
does not depend on argv: systemd*, cron, rsyslogd, dbus-daemon, agetty, journald, sshd,
containerd / dockerd, udevadm and the like, except the argv-driven forwarders / launchers that look like them
(`ARGV_DRIVEN_BINARIES`: docker-proxy, systemd-socket-proxyd, systemd-socket-activate, systemd-run, systemd-inhibit,
systemd-cat, systemd-stdio-bridge, systemd-executor). Even a true verdict never settles a process that maps a library
outside the system library directories (`LD_PRELOAD=/tmp/x.so sleep infinity`; `hasNonSystemLibrary`). Tools whose behaviour is chosen by argv or input (ssh,
socat, nc, curl, wget, rsync, the docker CLI) and every interpreter and shell (python, node, bash,
java, perl, ruby) are false even when they ship in the image: the binary is fine but says nothing
about the script or command line it runs. Such a verdict only decides the binary (a finding on the
workload's binary subject); process-level evidence (remotes, listeners, argv signatures) of the
processes running it is never voided by it, and those processes stay undecided.

`analyze --verdicts FILE` turns verdicts into evidence on every process running that sha256:
human / image give grade `definite` (source `human` / `kb`), model gives `weak` (source `model`,
never decides). A "benign" verdict marks the processes it explains as decided without a finding.

## Undecided = per binary

A process is decided when it has a definite / strong finding, or a non-model verdict explains it;
otherwise it is undecided and belongs to a group of its executable: sha256; processes without an exe
hash (over the hash cap) group by exe path and are flagged; interpreters group by (sha256, script path: the sensor sends no script content; a binary whose facts contradict its interpreter name, i.e. Go buildinfo or a YARA hit, is a plain binary); an executable over the sensor hash cap (256 MiB) scores to the top; facts with `incomplete` stages add to the score without counting as evidence; a group shows at most one representative process per workload.
Group keys are safe strings (`<sha256>`, `<sha256>@<script path hash>` or `@inline`, `nohash:<path hash>`).
`report.json` carries each group with up to three representative processes, the binary facts, the
weak evidence and a ranking score; `report.md` lists groups. `investigate` runs the model on a group:
the bundle is the binary's facts plus the representatives, untrusted strings capped.

## Commands

All through one CLI (`pnpm --filter @nyabase/inspector cli <command>`, `src/cli.ts`):

```
analyze --snapshot F [--facts-dir D] [--kb D] [--inventory F] [--verdicts F] --out DIR
investigate --report DIR --env F --model M [--limit N] [--min-score N] [--artifacts D] [--kb D] [--concurrency 4] --out FILE
eval-cases --out FILE [--kb D] [--seed 1] [--per-template 2] [--no-synthetic] [--corpus DIR] [--from-report DIR --labels F]
eval --env F --cases FILE --models a,b --out DIR [--kb D] [--concurrency 4] [--limit N] [--resume]
kb-check [--kb D]
```

`investigate` appends model suggestions to FILE in the verdict format (always `by: "model"`, the
model has no way to emit another) and writes the full trace to the sibling `.trace.jsonl`.
Interpreter groups and groups without an exe hash have no per-binary verdict: trace only.
Eval cases come from three sources, all on real KB ids: synthetic templates (including evasion
ones: renamed frpc, a miner called python3, tailscaled called dockerd, a fake systemd), the corpus
(`.local/inspector/corpus`: `manifest.json` array + `facts/<sha256>.json`; each binary under its
real name and two evasive names), and pilot groups labelled by a human
(`--from-report DIR --labels F`, JSONL `{ key, category, family, note }`, the bundle is exactly the
one `investigate` builds). Tests use the small fixture KB in `src/__fixtures__/kb`.

## Pilot flow (offline, before the online services exist)

1. On a host: `docker run` the `nyabase-sensor` image read-only with the
   host PID namespace → `snapshot.json` on stdout.
2. Ask the sensor for unknown executables → `artifacts/<sha256>`.
3. `docker run --network none --read-only nyabase-analyzer` over the
   artifacts → `facts/<sha256>.json`.
4. `inspector analyze` → findings report; `inspector investigate` runs the
   model on the undecided binaries; `inspector eval-cases` + `inspector eval` compare models
   on labelled cases.

## Online service (`inspector serve`, phase P0: shadow mode)

Decisions are recorded, nothing is enforced. One process: the sensor HTTP API, processing, the
analyzer queue, the Backend control link and (optionally) the model worker. Code in `src/service/`
(logic) and `src/store/` (Kysely + `migrations/`; 000001 and 000002 are in production and pinned by `store/migrator.test.ts`, never edit them).

```
inspector serve --config inspector.yaml    # env: INSPECTOR_TOKEN (required); overrides INSPECTOR_DATABASE_URL, INSPECTOR_BACKEND_URL,
                                           #      INSPECTOR_LISTEN_ADDRESS, INSPECTOR_PORT, INSPECTOR_PUBLIC_URL, INSPECTOR_DATA_DIR, INSPECTOR_KB_DIR
inspector image-verdicts import FILE.jsonl --config inspector.yaml   # `by: "image"` verdict lines; idempotent
bash packages/inspector/scripts/smoke-serve.sh                       # throwaway PG db + service + mock Backend + fake sensor
```

```yaml
listen: { address: 127.0.0.1, port: 8480 }   # plain HTTP: terminate TLS in a reverse proxy in front (sensors use https://publicUrl)
publicUrl: https://inspector.example.org      # what sensors reach; used in the install command
databaseUrl: postgres://inspector@db/inspector # the inspector's OWN database, never nyabase's
backend: { url: wss://backend.example.org/ws/inspector }   # bearer = INSPECTOR_TOKEN (env only)
kbDir: /opt/inspector/kb                      # default: the seed shipped with the package
dataDir: /var/lib/inspector                   # artifacts/ (executables, mode 0644 in a 0700 dir) and tmp/
analyzer: { image: "nyabase-analyzer:latest", docker: docker, batchTimeoutSeconds: 2400, maxArtifactBytes: 536870912 }
sensor: { intervalSeconds: 60, pendingIntervalSeconds: 10 }
artifacts: { maxBytes: 21474836480 }          # LRU by last seen; executables waiting for analysis are never evicted
model: { enabled: false, envFile: null, name: null, maxInvestigationsPerHour: 20, autoInvestigate: false }
```

How it fits together:

- **Sensors** enroll with a one-time `nyie.` token (an admin creates it through `POST /sensor-enrollments`; only
  sha256 of the secret is stored) and report with `nyis.<id>.<secret>`. A report is stored idempotently on
  (sensor, run, seq); only the latest snapshot per sensor is kept (raw snapshots hold command lines) and it is
  deleted when the sensor is revoked.
- **Processing** (`processing.ts`) runs the offline pipeline over that host's latest snapshot with the stored facts,
  the effective verdicts (human > image > model, newest) and the latest Backend inventory. Findings are upserted
  (seen times = observation time); the host's findings absent from the evaluation become inactive (deleted after
  30 days). Single-flight per host.
- **Artifacts**: executables with no facts and no human / image verdict are requested from the sensor (one outstanding
  request per sensor, at most 16 items); an upload is accepted only for requested sha256 names whose content hashes to
  the name. The analyzer (`docker run` with the flags of `tools/analyzer/README.md`, on a per-batch directory of hard
  links, concurrency 1) turns them into facts, then the hosts running them are re-evaluated. Unanswered requests
  expire after 10 minutes; three failed fetches mark a binary `unavailable`.
- **Control link** (`control-link.ts`): the Backend sends the whole inventory (persisted; every host is re-evaluated)
  and gateway requests, answered by the admin API (`admin-api.ts`), which re-checks the role (reads user_admin, writes
  admin). It reconnects 1 s to 60 s, forever; sensors and processing keep working while the Backend is down.
- **Verdicts**: `PUT /binaries/:sha/verdict` stores a `human` verdict (producer = caller, the impersonator goes to
  `admin_log`); `DELETE` withdraws human verdicts (history is kept, `revoked_at`). The model only writes `model`
  suggestions (weak evidence); its queue runs when `model.enabled`, at most `maxInvestigationsPerHour`.
- **Automatic investigation** (`model.autoInvestigate`, needs `model.enabled`, default off; `auto-investigation.ts`): after each host
  evaluation every investigable undecided group (a plain binary: not a script, not hash-less) is queued as `requested_by = 'auto'`
  when its facts have settled (`analyzed` or `unavailable`, so the model sees them), no human / image verdict decides it, the
  configured model has neither a suggestion nor a finished investigation for it, it is not already queued, and fewer than 2 automatic
  real automatic investigations failed in the last 7 days. Transient failures (the model never answered: gateway down, timeout, 429; trace `transient: true`) do not count and pause the queue for 5 minutes; "no longer running undecided" / "no longer wanted" endings are `quiet` (tolerated up to 5 a week). A queued automatic row is re-checked when claimed and dropped quietly if stale. Quiet rows and transient rows that spent no tokens do not count against `maxInvestigationsPerHour`.
  One batched query per evaluation. The worker claims admin requests before automatic ones; `maxInvestigationsPerHour` bounds both.
  The bundle is the same one an admin request builds: nothing new goes to the model.
- **Re-analysis** (`analysis-worker.ts`): the analyzer's version is `<base>+<12 hex>`, a hash of its `.py` sources and of the YARA rules it was
  given, so it changes by itself when the analyzer or the rules do. The service asks for it in the background at startup (an empty batch, same sandbox flags, 60 s timeout, retried every 10 minutes while unknown)
  and reads it from every batch response. Binaries whose stored `extractor_version` differs (and `unavailable` ones the analyzer gave up on),
  whose executable is still on disk, are analyzed again, 8 at a time, only when no new binary is waiting. Their old facts stay in use until
  the new ones are saved; a failed attempt keeps them and is not repeated until the analyzer changes again (`analysis_version_tried`);
  failure counters (collected under another version) and the `analysis_failed` flag are reset. New facts that are `incomplete` where the old ones were not are discarded (old facts kept, attempt recorded). Eviction takes binaries not due for re-analysis first. `POST /binaries/:sha256/reanalyze` (admin) queues it by hand: executable on disk
  = analyze (`mode: analysis`); a decided binary that was never fetched is fetched and analyzed too (the request overrides "decided binaries are not fetched"); gone but running on a live host = the sensor is asked for it again, the facts stay (`mode: fetch`,
  waits behind the sensor's outstanding request; one open re-fetch per sha across hosts, retried only after the usual retry cutoff); otherwise 409 `REANALYZE_UNAVAILABLE`. Written to `admin_log` as `binary.reanalyze`.
- **Counts**: `GET /binaries?state=undecided` defaults to `running=true`: binaries that need triage now, i.e. a plain undecided group
  (key = sha256) in a live host's latest evaluation without a deciding verdict (interpreters and binaries decided by findings are not
  in it); `running=false|all` shows the rest. For other states `running` means "in some live host's snapshot". `binaries.undecided_seen_at`
  (written at most hourly by the evaluation) records that a binary ever needed triage (the stats' `newBinariesUndecided`).
  The overview's `undecidedBinaries` (and stats `undecidedNow`) is exactly that list's size; `undecidedOtherGroups` counts interpreter / hash-less undecided groups.
  A decided binary that was never fetched is `factsState: "not_needed"` in the DTO (the database keeps `pending`).
- **Shadow-period statistics**: `GET /stats?days=N` (default 14, max 60, days in Asia/Shanghai): per day the new binaries (and how many are still
  undecided / decided by image / human), human verdicts, investigations done / failed (auto vs manual) and new findings by grade, plus the
  model-vs-human agreement over binaries that have both (exact category, and allowed vs prohibited by the KB's `allowed`).
- After `image-verdicts import`, hosts pick the verdicts up with their next snapshot.

Tests: `NYABASE_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres pnpm --filter @nyabase/inspector test`
(`*.pg.test.ts` create a uniquely named database each and are skipped without the variable).
