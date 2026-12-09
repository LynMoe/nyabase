# nyabase-analyzer

Sandboxed static extractor `elf-static` for the container inspector. It reads
executables collected by the sensor and prints **facts** (`BinaryFacts`,
`packages/inspector/src/model/facts.ts`); it makes no judgement. Contract:
`packages/inspector/src/analyzers/contract.ts` (batch JSON on stdin, one result
per item in request order on stdout, exit 0 even if single items fail; non-zero
only when the batch cannot run: bad request = 2, a YARA rule file that does not
compile = 3, message on stderr). `version` in the response is
`<BASE_VERSION>+<12 hex>`: the hash covers every `.py` source of the analyzer and the `.yar` files of the
request's `yaraDir`, so it changes by itself whenever the code or the rules change (the inspector re-analyzes
binaries whose stored version differs). An empty `items` list is a valid batch and just reports the version.

## What it extracts

- `sha256` (recomputed; mismatch = item error), `size`, `magic` (`file -b`), `format` (`elf` by magic, `script` by `#!`, else `other`).
- `elf`: `machine` (pyelftools `e_machine` without `EM_`, lower case: `x86_64`, `aarch64`, `arm`), `static` (no PT_INTERP), `stripped` (no `.symtab`; true when there is no section table), `interpreter`, `needed` (DT_NEEDED), `sections` (names, 64 max). Parsing is best effort: a truncated or malformed ELF still yields `format: "elf"` with `elf: null` or partial values.
- `goBuildInfo`: own implementation of Go `debug/buildinfo` (`buildinfo.py`), found through `.go.buildinfo` or the 16-aligned magic; inline (Go >= 1.18) and pointer (older, either endianness, 32/64 bit) layouts. Gives `goVersion`, `path`, `mainModule`, `deps` (module paths), `settings` (`build` lines). Works on stripped / renamed / recompiled binaries.
- `rustCrates`: crate names from `.cargo/registry/src/<index>/<crate>-<ver>/` and cargo git checkouts, plus `std` / `core` / `alloc` from `/rustc/<hash>/library/<x>/` (so a non-empty list marks Rust). Sorted, 100 max.
- `packer`: `upx` (`UPX!` in the first KiB, or sections `UPX0`/`UPX1`), whole-file Shannon entropy, max entropy over executable sections (executable segments when the section table is gone).
- `yara`: every `*.yar` under `yaraDir` (null = skip), rule names that matched.
- `tlsh`: digest of the first 64 MiB, null when TLSH cannot hash it.
- `notableStrings`: <= 200 strings of <= 200 chars: protocol/tool words with a little context (stratum, vmess, tailscale, wireguard, ...), URLs, domains with a known TLD, `ip:port`, Go module paths (reduced to `host/owner/repo`). Per-category caps keep one category from crowding out the rest.

### UPX

If the file is UPX-packed, a copy is unpacked with `upx -d -o /tmp/<tmp>/unpacked`
(decompression only, the target is never executed; output bounded by RLIMIT_FSIZE,
CPU limit and timeout). `goBuildInfo`, `rustCrates`, `notableStrings` and `yara` are
then also taken from the unpacked copy and merged (the packed file's own
results first). `sha256`, `size`, `elf`, `entropy`, `tlsh` and `magic` always describe the
file as given; the schema has no "unpacked" marker (`packer.upx` says it was packed).
UPX variants with a scrubbed header cannot be unpacked; they still show high entropy.

## What it never does

Execute, load or `ldd` an input; use the network; write outside `/tmp`. Every
read is bounded (max file 512 MiB, string scan 128 MiB, 150 s budget per item),
every stage is guarded so one failure does not lose the other facts, and each
item is isolated (error result, batch continues).

Time: each stage (`extract.SLICES`) runs in its own slice of the item budget
(one-shot `SIGALRM` per stage; `Budget` is a `BaseException`, so a stage cannot
swallow it). Cheap evidence stages (go build info, strings, YARA, crates) run
before the section-table walk, so a hostile section table cannot starve them.
Section headers are parsed here, not by pyelftools: at most 4096 headers, names
read at most 256 bytes, at most 256 MiB hashed for section entropy.
`facts.incomplete` lists the stages that ran out of time, had no time left or
failed (`strings`, `elf:sections`, `unpacked:yara`, `strings-error`, ...) and the
caps that were hit (`elf:sections-capped`, `elf:name-truncated`,
`elf:entropy-capped`); `[]` means nothing was cut. The facts from the other
stages are still returned. Residual: a single C call (a regex scan, `file`) is
only interrupted when it returns to Python; `file`/`upx` are subprocesses with timeouts.

## Run

```sh
docker build -t nyabase-analyzer:<tag> tools/analyzer
docker run --rm -i --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs /tmp:size=512m --memory=2g --cpus=2 \
  -v <artifacts>:/artifacts:ro -v <yara>:/yara:ro nyabase-analyzer:<tag> < request.json
```

The image runs as uid 65534. Python deps are pinned in the Dockerfile
(`pyelftools`, `yara-python`, `py-tlsh`; `file`, `upx-ucl` from apt).

## Tests

`tools/analyzer/test.sh` builds the image, runs the Python unit tests
(`tests/test_buildinfo.py`, `tests/test_budget.py`, run **inside the image**, so no local pyelftools is
needed), generates samples with throwaway
`golang` containers (dynamic C binary, static stripped Go binary from module
`example.com/inspector-sample` with `golang.org/x/text`, renamed copy,
UPX-packed copy, shell script, garbage, truncated ELF, empty file, missing
file), runs the image with the production flags, asserts on the JSON, and
checks that a non-compiling rule file fails the batch. Needs docker and network.

## Corpus (evaluation, never executed)

```sh
tools/analyzer/corpus/fetch.sh [family...]   # GitHub release API; GITHUB_TOKEN optional
tools/analyzer/corpus/run.sh [image]         # facts/<sha256>.json + summary table
```

Downloads official linux-amd64 binaries (frp, xray, v2ray, sing-box, mihomo,
hysteria, gost, chisel, cloudflared, tailscale, netbird, easytier, rathole,
bore, nebula, xmrig, lolMiner) to `/root/nyabase/.local/inspector/corpus/<family>/`
with `manifest.json`. `CORPUS_DIR` overrides the location. The directory is
git-ignored (`.local/`).
