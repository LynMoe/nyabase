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
- Evidence from the model is `weak` at most and never lowers other evidence.
- Pilot data (snapshots, artifacts, reports) holds users' command lines:
  it lives only under the git-ignored `.local/inspector/`, never in the repo.
- The model gateway credentials are read from an env file path given on the
  command line (`.local/inspector/litellm.env`); never commit or log them.
- Source size limits apply (800 lines a file, 150 a function).

## Pilot flow (offline, before the online services exist)

1. On a host: `docker run` the `nyabase-sensor` image read-only with the
   host PID namespace → `snapshot.json` on stdout.
2. Ask the sensor for unknown executables → `artifacts/<sha256>`.
3. `docker run --network none --read-only nyabase-analyzer` over the
   artifacts → `facts/<sha256>.json`.
4. `inspector analyze` → findings report; `inspector investigate` runs the
   model on what the rules left undecided; `inspector eval` compares models
   on labelled cases.
