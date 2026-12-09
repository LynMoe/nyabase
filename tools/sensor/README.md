# nyabase-sensor

Read-only host sensor for the container inspector. It reads `/proc` on a GPU host and prints facts about
the processes in nyabase container cgroups. It knows nothing about users or policy: the inspector
(`packages/inspector`) attributes cgroups to containers and decides what is prohibited.

Output contract: `packages/common/src/protocol/inspection-observation.ts` (`zInspectionSnapshot`,
`zInspectionArtifactRequest`). A vitest contract test
(`packages/inspector/src/contract/sensor-snapshot.test.ts`) validates a snapshot of the fixture tree
(`packages/inspector/src/__fixtures__/sensor-snapshot.json`) against that schema. Regenerate it with:

```bash
cd tools && cargo run -q -p nyabase-sensor -- snapshot --proc sensor/tests/fixtures/proc --clock-ticks 100 \
  | python3 -m json.tool --no-ensure-ascii > ../packages/inspector/src/__fixtures__/sensor-snapshot.json
```

## Commands

```
nyabase-sensor snapshot [--proc DIR] [--cgroup-filter REGEX]... [--hash-max-bytes N] [--clock-ticks N]
nyabase-sensor fetch    [--proc DIR] [--max-bytes N]   # JSON array of artifact requests on stdin, tar on stdout
nyabase-sensor enroll   --inspector URL --token T --credential-file F [--ca FILE]
nyabase-sensor run      --inspector URL --credential-file F [--ca FILE] [--interval SECONDS] [--outbox-max N]
                        [--proc DIR] [--cgroup-filter REGEX]... [--hash-max-bytes N]
```

- `snapshot` prints one `InspectionSnapshot` JSON document. Without `--cgroup-filter` it keeps processes whose
  cgroup v2 path has a component `lxc.payload.nyc-<32 hex>` or `incus-[<prefix>-]nyc-<32 hex>.scope` (the
  same patterns as `packages/agent/src/container-cgroup.ts`). Giving any `--cgroup-filter` replaces the defaults.
  The path is the one in `/proc/<pid>/cgroup`, so the sensor must run in the **host cgroup namespace**
  (`--cgroupns=host`); in a private cgroup namespace the paths are relative to its root and the defaults match nothing.
- `fetch` re-reads each requested executable through `/proc/<pid>/exe`, checks that `/proc/<pid>/stat` start
  ticks still match, and streams it into the tar as an entry named by the requested `<sha256>` (header size = size at
  open, content hashed on the way, 256 KiB chunks). The entry is written whenever the file could be opened and its first
  chunk read, even if the content turns out not to match (hash differs, read error or timeout: the entry is padded with
  zeros to the header size); the consumer must verify each entry's sha256. Why an entry is bad, and every item that
  could not be read at all (including ones skipped to stay under the 768 MiB upload budget), is listed in the final
  entry `errors.json` (always present, `[]` when clean). Another pid with the same sha256 is only tried while nothing
  has been written for that sha256.
- `--proc` points at another proc tree (tests use `tests/fixtures/proc`); `--clock-ticks` overrides
  `sysconf(_SC_CLK_TCK)` for fixtures.

## Online mode (`enroll` / `run`)

Contract: `packages/common/src/protocol/inspection-sensor.ts`. The sensor only connects out (HTTPS; `http://` is
accepted only for 127.0.0.1 / ::1, e.g. an ssh tunnel); the inspector never connects to a host.

- `enroll` POSTs `/api/sensor/enroll` once with the admin's one-time token (`nyie.…`, 24 h), hostname, boot id and
  version, and writes the returned credential (`nyis.…`) atomically to `--credential-file` with mode 0600 (a missing
  parent directory is created 0700). `--ca FILE` is a PEM CA for the inspector's certificate; it replaces the built-in
  web roots. Proxy environment variables are ignored.
- `run` takes a snapshot every interval and sends it as a `SensorReport` (`POST /api/sensor/report`, gzip body, bearer
  credential). Threads:
  1. **snapshot** pushes serialized snapshots into a bounded outbox (`--outbox-max`, default 8; the oldest is dropped and
     counted in `dropped` when full) and never waits for the network;
  2. **sender** sends the outbox oldest-first. `runId` is random per start, `seq` counts from 1 per report (heartbeats
     included). A failed report is retried unchanged (same seq) with backoff 1 s doubling to 60 s plus jitter; 401/403
     (credential possibly revoked) is logged loudly and retried every 5 minutes; other 4xx drops that report. With nothing
     to send for 2x the interval it sends a heartbeat (snapshot null) so pending requests still arrive. The response's
     `nextReportInSeconds` becomes the new interval, clamped to 10..3600 s (`--interval` is the initial value, default 60);
  3. **artifacts** serves `artifact.fetch` requests one at a time, so a large upload never delays reports: the same code
     as `fetch` streams the tar (via a pipe, one 256 KiB chunk in memory at a time, at most 768 MiB) into
     `PUT /api/sensor/artifacts/<id>`. Each item's read runs on a probe thread with a deadline (30 s to open, plus
     size / 8 MiB/s); a read that misses it becomes that item's `errors.json` entry ("read timed out") and the tar goes on. At most
     4 abandoned reads may still be stuck; beyond that items fail fast. The PUT has an overall timeout sized from the job. Unknown request kinds are ignored.
- Logs go to stderr, one line per event; credentials, tokens and process arguments are never logged. Transient errors
  never end the process; it exits non-zero only on bad flags, an unreadable credential file, or a stopped thread.
- Test/CI helpers: `--min-interval N` (hidden; lowers the interval clamp below the contract's 10 s) and the integration
  test's `NYABASE_SENSOR_CAPTURE_REPORT=<path>`, which writes the first captured report; the vitest fixture
  `packages/inspector/src/__fixtures__/sensor-report.json` comes from there:

```bash
cd tools && NYABASE_SENSOR_CAPTURE_REPORT=$PWD/../packages/inspector/src/__fixtures__/sensor-report.json \
  cargo test -p nyabase-sensor --test daemon reports_carry
```

### systemd install

```bash
sudo tools/sensor/deploy/install.sh --inspector https://inspector.example --token nyie.… [--ca ca.pem] [--binary ./nyabase-sensor]
```

`deploy/install.sh` (root only, idempotent) copies the static binary to `/usr/local/bin`, creates the
`nyabase-sensor` system user, enrolls as that user (only when there is no credential yet, or with `--reenroll`), and
enables `deploy/nyabase-sensor.service`: ambient/bounding capabilities `CAP_SYS_PTRACE CAP_DAC_READ_SEARCH` only,
`NoNewPrivileges`, `ProtectSystem=strict`, `ProtectHome`, `PrivateTmp`, `RestrictAddressFamilies=AF_INET AF_INET6 AF_UNIX`,
`CPUQuota=50%`, `MemoryMax=512M`, `TasksMax=64`, `SystemCallFilter=~ptrace process_vm_readv process_vm_writev`, `Nice=10`, idle IO. Do not add `ProtectProc=` / `ProcSubset=`: they hide
other processes. Checked: the same hardening properties on a transient unit (`systemd-run`, non-root, the two
capabilities) produced the same snapshot as root (same processes, same hashed executables, same sockets), so
`ProtectHome=yes` and friends do not hide `/proc/<pid>/exe` targets. The binary can be taken from the image:
`docker create --name s nyabase-sensor:dev x; docker cp s:/nyabase-sensor .; docker rm s`.

## What it reads

Per process: `stat`, `status` (real uid, VmRSS), `cmdline`, `cgroup`, `maps` (executable `.so` mappings),
`ns/net` and `ns/mnt` links, `fd/` links (socket inodes), and the executable **only through `/proc/<pid>/exe`**
(readlink, `open` + `fstat`, streaming sha256, cached across snapshots per (dev, ino, size, mtime_ns, ctime_ns), entries unseen for 3 snapshots dropped).
Per network namespace, once through any member pid: `net/tcp`, `tcp6`, `udp`, `udp6`, `net/dev`.
Host: `sys/kernel/{hostname,osrelease,random/boot_id}`.

Argument vectors are redacted at the source (`«redacted»`): `key=value` and the value after a bare flag when the
name contains password / passwd / pwd / secret / token / apikey / api_key / api-key / access_key / accesskey /
auth / credential / private_key; arguments shaped like `sk-`, `ghp_`/`gho_`/…, `github_pat_`, `AKIA…`, JWTs,
`hf_`, `xoxb-`/`xoxp-` tokens; and the password in `scheme://user:PASS@host`. Capped at 64 arguments and 4 KiB.

Caps (reported in `truncated` / `errors`, never fatal): 16384 processes globally and 2048 per container (the global cap
is shared round-robin between containers), 4096 sockets per netns (kept balanced over connected / listening / loopback, so
a flood of one kind cannot hide the rest), 256 interfaces per netns, 64 libraries per process (512 B per path, 16 KiB per
process), 8192 fds per process, 500 errors, 32 MiB serialized per snapshot (4 MiB per container; beyond it per-process
detail and then whole processes are dropped), 1 GiB per hashed file (`--hash-max-bytes`; deadline 5 s + size / 8 MiB/s, at most 180 s), 512 MiB per fetched executable (`--max-bytes`), 8 GiB newly hashed per
snapshot (cached hashes are free; files are hashed round-robin by container, smallest first).

Blocking reads: per-process reads and hashing run on a probe thread with a deadline (2 s, plus size / 8 MiB/s for hashing).
A process whose read times out is remembered (pid + start ticks) and from then on only its stat / status / namespaces are
read; `truncated` says so. More than 16 blocked probe threads, or no completed snapshot within 5 intervals (at least
2 minutes), makes the sensor exit so systemd restarts it. Snapshots are gzip-compressed as they are serialized; the outbox
is bounded by count and by 64 MiB. A process whose leader thread exited is read through a live thread.

## What it never does

Write any file (offline commands print to stdout only; `enroll` writes its own credential file, at enroll time,
and nothing else; it never writes anything of a workload), send a signal, `setns` into a namespace, execute anything, read
`/proc/<pid>/environ`, or resolve a path inside a container root (`/proc/<pid>/root/...` is never touched:
absolute symlinks there would resolve against the host). Processes that vanish while being read are skipped
silently; other failures go to `errors[]`.

## Running it in Docker

```bash
docker build -f tools/sensor/Dockerfile -t nyabase-sensor:dev tools   # static musl binary, FROM scratch (~1.6 MB)

# offline snapshot (no network)
docker run --rm --pid=host --cgroupns=host --network=none --read-only \
  --cap-drop=ALL --cap-add=SYS_PTRACE --cap-add=DAC_READ_SEARCH \
  --security-opt=no-new-privileges --security-opt=apparmor=unconfined \
  --cpus=1 --memory=1g --pids-limit=64 nyabase-sensor:dev snapshot

# online: enroll once, then run (a volume holds the credential; the network is needed now)
docker volume create nyabase-sensor-state
docker run --rm -v nyabase-sensor-state:/state --read-only nyabase-sensor:dev \
  enroll --inspector https://inspector.example --token nyie.… --credential-file /state/credential
docker run -d --name nyabase-sensor --restart=always \
  --pid=host --cgroupns=host --read-only -v nyabase-sensor-state:/state \
  --cap-drop=ALL --cap-add=SYS_PTRACE --cap-add=DAC_READ_SEARCH \
  --security-opt=no-new-privileges --security-opt=apparmor=unconfined \
  --cpus=0.5 --memory=512m --pids-limit=64 \
  nyabase-sensor:dev run --inspector https://inspector.example --credential-file /state/credential
```

(`--ca` needs the PEM mounted into the container.)

| flag | why |
| --- | --- |
| `--pid=host` | see the host's `/proc` (all container processes) |
| `--cgroupns=host` | `/proc/<pid>/cgroup` shows full host paths, which the container-cgroup patterns are anchored on |
| `--network=none` | offline `snapshot` / `fetch` need no network; `run` and `enroll` do (default bridge is enough) |
| `--read-only` | the sensor writes nothing but its credential, and that goes to the volume at enroll time |
| `--cap-drop=ALL` | start from nothing |
| `--cap-add=SYS_PTRACE` | `/proc/<pid>/{exe,maps,fd}` of processes with other uids (isolated idmaps shift container root to a high host uid) need `PTRACE_MODE_READ_FSCREDS`, which root only has with CAP_SYS_PTRACE. Without it every exe and maps read fails. |
| `--cap-add=DAC_READ_SEARCH` | `/proc/<pid>/fd` directories are mode 0500 owned by the process uid; listing them for socket attribution needs it (measured: without it a few fd listings fail, sockets lose their pids) |
| `--security-opt=no-new-privileges` | nothing it runs may gain privileges |
| `--security-opt=apparmor=unconfined` | **required on Incus hosts**: there the Incus container profile denies `/proc/<pid>/exe` reads from docker-default's confinement, so every executable hash fails. Plain systemd services run unconfined anyway, which is why the systemd install needs nothing like it. On hosts without such a profile docker-default was sufficient (identical results measured on a plain Debian host). |
| `--cpus --memory --pids-limit` | bound a misbehaving sensor |

`fetch` takes the same flags plus `-i` (stdin) and writes the tar to stdout.

The sensor does not need to run as root inside the container beyond holding those capabilities; it must still run
as uid 0 (or have the capabilities in its effective set) to read other users' `/proc` entries.
