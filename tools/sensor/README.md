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
```

- `snapshot` prints one `InspectionSnapshot` JSON document. Without `--cgroup-filter` it keeps processes whose
  cgroup v2 path has a component `lxc.payload.nyc-<32 hex>` or `incus-[<prefix>-]nyc-<32 hex>.scope` (the
  same patterns as `packages/agent/src/container-cgroup.ts`). Giving any `--cgroup-filter` replaces the defaults.
  The path is the one in `/proc/<pid>/cgroup`, so the sensor must run in the **host cgroup namespace**
  (`--cgroupns=host`); in a private cgroup namespace the paths are relative to its root and the defaults match nothing.
- `fetch` re-reads each requested executable through `/proc/<pid>/exe`, checks that `/proc/<pid>/stat` start
  ticks still match, hashes it, and puts it in the tar as `<sha256>` only if the hash equals the requested one.
  Problems are listed in the final entry `errors.json` (always present, `[]` when clean).
- `--proc` points at another proc tree (tests use `tests/fixtures/proc`); `--clock-ticks` overrides
  `sysconf(_SC_CLK_TCK)` for fixtures.

## What it reads

Per process: `stat`, `status` (real uid, VmRSS), `cmdline`, `cgroup`, `maps` (executable `.so` mappings),
`ns/net` and `ns/mnt` links, `fd/` links (socket inodes), and the executable **only through `/proc/<pid>/exe`**
(readlink, `open` + `fstat`, streaming sha256, cached per (dev, ino, size, mtime) so a binary is hashed once).
Per network namespace, once through any member pid: `net/tcp`, `tcp6`, `udp`, `udp6`, `net/dev`.
Host: `sys/kernel/{hostname,osrelease,random/boot_id}`.

Argument vectors are redacted at the source (`«redacted»`): `key=value` and the value after a bare flag when the
name contains password / passwd / pwd / secret / token / apikey / api_key / api-key / access_key / accesskey /
auth / credential / private_key; arguments shaped like `sk-`, `ghp_`/`gho_`/…, `github_pat_`, `AKIA…`, JWTs,
`hf_`, `xoxb-`/`xoxp-` tokens; and the password in `scheme://user:PASS@host`. Capped at 64 arguments and 4 KiB.

Caps (reported in `truncated` / `errors`, never fatal): 16384 processes, 4096 sockets per netns, 64 libraries
per process, 8192 fds per process, 500 errors, 256 MiB per hashed file (`--hash-max-bytes`), 8 GiB hashed per run.

## What it never does

Write any file (output goes to stdout only), send a signal, `setns` into a namespace, execute anything, read
`/proc/<pid>/environ`, or resolve a path inside a container root (`/proc/<pid>/root/...` is never touched:
absolute symlinks there would resolve against the host). Processes that vanish while being read are skipped
silently; other failures go to `errors[]`.

## Running it in Docker

```bash
docker build -f tools/sensor/Dockerfile -t nyabase-sensor:dev tools   # static musl binary, FROM scratch (~2 MB)

docker run --rm \
  --pid=host --cgroupns=host --network=none --read-only \
  --cap-drop=ALL --cap-add=SYS_PTRACE --cap-add=DAC_READ_SEARCH \
  --security-opt=no-new-privileges \
  --cpus=1 --memory=1g --pids-limit=64 \
  nyabase-sensor:dev snapshot
```

| flag | why |
| --- | --- |
| `--pid=host` | see the host's `/proc` (all container processes) |
| `--cgroupns=host` | `/proc/<pid>/cgroup` shows full host paths, which the container-cgroup patterns are anchored on |
| `--network=none` | the sensor needs no network; it reads other namespaces' tables through `/proc/<pid>/net` |
| `--read-only` | it never writes; stdout only |
| `--cap-drop=ALL` | start from nothing |
| `--cap-add=SYS_PTRACE` | `/proc/<pid>/{exe,maps,fd}` of processes with other uids (isolated idmaps shift container root to a high host uid) need `PTRACE_MODE_READ_FSCREDS`, which root only has with CAP_SYS_PTRACE. Without it every exe and maps read fails. |
| `--cap-add=DAC_READ_SEARCH` | `/proc/<pid>/fd` directories are mode 0500 owned by the process uid; listing them for socket attribution needs it (measured: without it a few fd listings fail, sockets lose their pids) |
| `--security-opt=no-new-privileges` | nothing it runs may gain privileges |
| `--cpus --memory --pids-limit` | bound a misbehaving sensor |

`fetch` takes the same flags plus `-i` (stdin) and writes the tar to stdout.

AppArmor: on this Debian host Docker's default `docker-default` profile was sufficient (identical results with and
without `--security-opt=apparmor=unconfined`), so `unconfined` is not required here. A host with a stricter
profile that denies `ptrace read` on unconfined peers or `/proc/*/exe` reads would need it (or a tailored profile).

The sensor does not need to run as root inside the container beyond holding those capabilities; it must still run
as uid 0 (or have the capabilities in its effective set) to read other users' `/proc` entries.
