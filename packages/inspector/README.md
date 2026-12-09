# @nyabase/inspector

Container inspection: decides what runs in workloads (mesh VPNs, tunnels,
proxies, miners, …) from read-only observations. Design: the doc
"nyabase 容器巡查系统设计" (sections referenced below in brackets).

## Pieces and contracts

| Piece | Where | Contract |
| --- | --- | --- |
| Sensor (Rust, read-only, per host) | `tools/sensor` | emits `InspectionSnapshot` (`@nyabase/common`, `protocol/inspection-observation.ts`); `fetch` re-reads executables through `/proc/<pid>/exe` |
| Static extractor (Python, sandboxed) | `tools/analyzer` image `nyabase-analyzer` | `src/analyzers/contract.ts` batch JSON in/out → `BinaryFacts` |
| Knowledge base seed | `kb/` (categories, families, signatures, endpoints, YARA, `behaviour.yaml`) | `src/kb/format.ts` |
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
(`src/kb/verdicts.ts`): `{ sha256, category (KB id or "benign"), family, by, producer, explainsProcess, note, confidence?, at }`.
`confidence` (0..1, optional) is the model's confidence in a suggestion; absent / null means none recorded and the suggestion is not a claim for triage.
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

## Triage: which undecided groups need a person (`src/pipeline/triage.ts`)

Findings, fusion, verdict evidence and voiding are untouched. Triage only decides whether an undecided group needs a person,
from clues: what the program claims to be, how it was started, what its network does. Nothing is downloaded or compared with
release packages. A name or path never becomes identity and never voids evidence. Triage is recomputed on every evaluation
and never stored as a verdict: when behaviour changes, the group comes back on the next snapshot. `UndecidedGroup.triage`
(`GroupTriage`, contract in `pipeline/triage-types.ts`) is computed from ALL processes of the group, the binary facts, the
raw evidence, the verdicts and a `PeerDirectory` (`PipelineInput.peers`; absent = no address is a known container, platform
or internal network, so any non-loopback inbound connection is external). `Report.counts.triage` counts the three statuses.

- `flagged`: any red flag (below) on any process of the group or on the binary: a case for a person, one per flagged workload
  (`flaggedWorkloads`; a binary-level flag, i.e. packed or a prohibited model suggestion, makes every workload running the group a case).
- `auto`: no flag and either quiet (no socket beyond loopback in any process), or an interpreter script group (judged by behaviour alone),
  or the binary has a claim of an allowed category: an image / human verdict (benign included), or a model suggestion that is allowed
  (grey included) or `benign` with `confidence >= triageModelConfidence` (default 0.75). Hash-less groups are auto only when quiet.
- `unclaimed`: a networked native binary with nothing saying what it is (hash-less ones too). The service shows them as waiting for
  analysis while the model works on them, and as needing a person when it is off, failed, said `unknown` or was not confident.
  A knowledge-base name / path signature is a clue and selects the profile but is never enough alone.

Red flags (`TriageFlagKind`), per process against the behaviour profile unless noted:
`prohibited_evidence` (evidence of a prohibited category, any grade, any source but the model, on the process, its binary or an endpoint
it talks to), `model_prohibited` (binary), `packed` (UPX or code-section entropy > 7.2, binary), `exe_location` (/tmp, /var/tmp, /dev/shm, memfd),
`deleted_with_network` (a deleted executable alone is common after upgrades), `masquerade` (comm / argv[0] is a kernel thread or a well-known
daemon name but the executable is not that program; thread names like `MainThread`, `tmux: server`, `(sd-pam)` are not),
`exposed_listener` (profile `listen: loopback`; UDP only outside the ephemeral range 32768+, where unconnected client sockets live),
`inbound_other_user` / `inbound_external` (an established connection to one of the netns's listening ports, from a container of
another user not sharing in either direction, or from an address that is not loopback / a container / platform / internal;
profile `inbound: none` makes any non-loopback inbound a flag, `any` allows all), `outbound_port` (an external peer on a port outside
`outboundPorts`; UDP 53 is always fine; 198.18.0.0/15 is the site's fake-IP DNS range, real internet hosts), `fan_out` (more than `maxPeers` distinct
external peers). Unknown owners (no inventory) never make a container "another user's". Flags are merged to one per (kind, workload), at most 16.

Inbound needs per-socket local ports: `ProcessFacts.remotes[].localPort` and `inbound` (the local port is a listening port of the same base
protocol in the same netns, held by any process: sshd session children do not hold the listening socket). `ProcessFacts.launch`
(systemd unit, nested Docker, login session) comes from the cgroup and only feeds clues; argv never appears in clues or flags.
Representatives prefer flagged processes (still one per workload); flags add to the group score.

### `kb/behaviour.yaml`

Profiles `{ listen: loopback | any, inbound: none | own | any, outboundPorts: [ports] | any, maxPeers }`: `defaults` (`native`, `interpreter`,
`identity` for image / human verdict binaries), `categories`, `families`. The profile is chosen by the claim: family, then category, then
the default (identity for verdict claims, interpreter for script groups, native otherwise; the verdict of an interpreter binary says nothing
about its script, so it does not pick the profile of a script group). **Names never open ports**: a claim made only by a name or path
signature keeps the default `outboundPorts` and `inbound` of its group kind and only borrows `listen` and `maxPeers`. Entries naming an unknown
category / family, ports outside 1-65535 or `maxPeers < 1` fail `kb-check`. A knowledge base without the file uses the built-in defaults
(`src/kb/behaviour.ts`). CLIProxyAPI (`cli-proxy-api`, devtools) is allowed for one's own use (`listen: any, inbound: own`); serving other users
is `proxy_service`. Calibration (2026-12-09, 7 hosts): codex, doubao, trae ckg_server, claude and VS Code's node only connect out to 443
with at most 8 peers and listen on loopback; python scripts listen on 0.0.0.0 and take connections from other containers of the same owner.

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
triage: { modelConfidence: 0.75, platformPeers: [], internalNetworks: [172.16.0.0/12, 192.168.0.0/16] }   # IPv4 CIDRs; platformPeers = the SSH / HTTP proxy hosts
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
  evaluation every investigable undecided group (a plain binary: not a script, not hash-less) whose triage is `unclaimed` is queued as `requested_by = 'auto'`, reason `undecided`
  (quiet and already-claimed groups never go to the model), when its facts have settled (`analyzed` or `unavailable`, so the model sees them), no human / image verdict decides it, the
  configured model has neither a suggestion nor a finished investigation for it, it is not already queued, and fewer than 2 automatic
  real automatic investigations failed in the last 7 days. Transient failures (the model never answered: gateway down, timeout, 429; trace `transient: true`) do not count and pause the queue for 5 minutes; "no longer running undecided" / "no longer wanted" endings are `quiet` (tolerated up to 5 a week). A queued automatic row is re-checked when claimed and dropped quietly if stale. Quiet rows and transient rows that spent no tokens do not count against `maxInvestigationsPerHour`.
  One batched query per evaluation. The worker claims admin requests before automatic ones; `maxInvestigationsPerHour` bounds both.
  The bundle is the same one an admin request builds: nothing new goes to the model.
  A `flagged` plain binary group is investigated too, once per flag episode (reason `flagged`): `binaries.flagged_since` is set when a live evaluation first flags it and cleared when no live
  evaluation does; it is queued when no `flagged` investigation finished since (transient and quiet endings do not count), unless a human verdict exists, under the same failure limits and the hourly cap, admin requests first.
  The bundle then carries the triage (flag kinds and workloads as trusted facts; the Chinese clue and flag lines, which quote user text, as untrusted data) and the prompt asks whether this use is normal for what the program is.
  A model suggestion stores its confidence (`verdicts.confidence`); only a suggestion at or above `triage.modelConfidence` counts as a triage claim.
- **Re-analysis** (`analysis-worker.ts`): the analyzer's version is `<base>+<12 hex>`, a hash of its `.py` sources and of the YARA rules it was
  given, so it changes by itself when the analyzer or the rules do. The service asks for it in the background at startup (an empty batch, same sandbox flags, 60 s timeout, retried every 10 minutes while unknown)
  and reads it from every batch response. Binaries whose stored `extractor_version` differs (and `unavailable` ones the analyzer gave up on),
  whose executable is still on disk, are analyzed again, 8 at a time, only when no new binary is waiting. Their old facts stay in use until
  the new ones are saved; a failed attempt keeps them and is not repeated until the analyzer changes again (`analysis_version_tried`);
  failure counters (collected under another version) and the `analysis_failed` flag are reset. New facts that are `incomplete` where the old ones were not are discarded (old facts kept, attempt recorded). Eviction takes binaries not due for re-analysis first. `POST /binaries/:sha256/reanalyze` (admin) queues it by hand: executable on disk
  = analyze (`mode: analysis`); a decided binary that was never fetched is fetched and analyzed too (the request overrides "decided binaries are not fetched"); gone but running on a live host = the sensor is asked for it again, the facts stay (`mode: fetch`,
  waits behind the sensor's outstanding request; one open re-fetch per sha across hosts, retried only after the usual retry cutoff); otherwise 409 `REANALYZE_UNAVAILABLE`. Written to `admin_log` as `binary.reanalyze`.
- **Triage** (what needs a person; the rules and the behaviour profiles are in the pipeline section): every evaluation stores each undecided group's triage in the host's evaluation document
  (`evaluation.triage`); it is recomputed on every snapshot and is never a verdict. Merged over the live hosts (`store/triage.ts`, the one definition used by the list, the counts and the statistics), for a plain binary (key = sha256):
  `needed` 待分诊 = flagged on some host, or unclaimed on some host and nobody is going to claim it (no deciding verdict, the model is not coming); `awaiting` 等待分析 = unclaimed, no deciding verdict, and an investigation is
  queued / running or the model investigates by itself (`model.autoInvestigate`) and has neither suggested nor finished an investigation for it (fewer than the automatic failure limits used); `auto` 自动归类 = every live evaluation says auto.
  A flagged binary stays needed even with an image verdict (flags are behaviour, the verdict is identity). `GET /binaries?triage=needed|awaiting|auto|all` lists by status (`state=undecided` with the default `running=true` is the `needed` list;
  `running=false` is the undecided rest); each binary DTO has `triage` (status, claim, profile, clues, flags with container name and owner, flagged workloads). Interpreter-script and hash-less groups are counted the same way per distinct group
  (`overview.counts.triage.neededScripts` / `autoScripts`; unclaimed counts as needed, nothing looks at them). Overview: `undecidedBinaries` = `triage.needed`, `undecidedOtherGroups` = `triage.neededScripts`. An evaluation written before triage existed
  counts its non-plain groups as needed until the host's next snapshot. `binaries.undecided_seen_at` (written at most hourly) records that a binary ever needed triage (flagged or unclaimed; the stats' `newBinariesUndecided`).
  A decided binary that was never fetched is `factsState: "not_needed"` in the DTO (the database keeps `pending`). The peer directory (containers by routed address, owners and share targets, `triage.platformPeers`, `triage.internalNetworks`) is built from the latest Backend inventory.
- **Shadow-period statistics**: `GET /stats?days=N` (default 14, max 60, days in Asia/Shanghai): per day the new binaries (and how many are still
  undecided / decided by image / human, and how many are classified automatically / need a person now), human verdicts, investigations done / failed (auto vs manual) and new findings by grade, plus the
  model-vs-human agreement over binaries that have both (exact category, and allowed vs prohibited by the KB's `allowed`).
- After `image-verdicts import`, hosts pick the verdicts up with their next snapshot.

Tests: `NYABASE_TEST_DATABASE_URL=postgres://postgres:postgres@127.0.0.1:55432/postgres pnpm --filter @nyabase/inspector test`
(`*.pg.test.ts` create a uniquely named database each and are skipped without the variable).
