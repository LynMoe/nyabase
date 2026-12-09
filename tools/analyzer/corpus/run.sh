#!/usr/bin/env bash
# Run the analyzer image over the corpus: writes <corpus>/facts/<sha256>.json and
# prints a summary table.   corpus/run.sh [image]   (default nyabase-analyzer:test)
set -euo pipefail
image=${1:-nyabase-analyzer:test}
corpus=${CORPUS_DIR:-/root/nyabase/.local/inspector/corpus}
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/artifacts" "$corpus/facts"
python3 -I - "$corpus" "$work" <<'EOF'
import json, os, shutil, sys
corpus, work = sys.argv[1:3]
man = json.load(open(corpus + "/manifest.json"))
items = []
for m in man:
    shutil.copyfile(f"{corpus}/{m['family']}/{m['file']}", f"{work}/artifacts/{m['sha256']}")
    items.append({"sha256": m["sha256"], "path": "/artifacts/" + m["sha256"]})
json.dump({"extractor": "elf-static", "yaraDir": None, "items": items}, open(work + "/req.json", "w"))
EOF
start=$(date +%s)
docker run --rm -i --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --tmpfs /tmp:size=512m --memory=2g --cpus=2 -v "$work/artifacts:/artifacts:ro" "$image" \
  <"$work/req.json" >"$work/resp.json"
echo "analyzer took $(( $(date +%s) - start ))s" >&2
python3 -I - "$corpus" "$work" <<'EOF'
import json, sys
corpus, work = sys.argv[1:3]
man = {m["sha256"]: m for m in json.load(open(corpus + "/manifest.json"))}
resp = json.load(open(work + "/resp.json"))
print("| family | file | goBuildInfo.path | rust | upx | tlsh | notable | size |")
print("|---|---|---|---|---|---|---|---|")
for r in resp["results"]:
    m = man[r["sha256"]]
    if not r["ok"]:
        print(f"| {m['family']} | {m['file']} | ERROR {r['error']} | | | | | {m['size']} |")
        continue
    f = r["facts"]
    json.dump(f, open(f"{corpus}/facts/{r['sha256']}.json", "w"), indent=1)
    g = f["goBuildInfo"]
    print(f"| {m['family']} | {m['file']} | {g['path'] if g else 'null'} | "
          f"{'yes(' + str(len(f['rustCrates'])) + ')' if f['rustCrates'] else 'no'} | "
          f"{'yes' if f['packer']['upx'] else 'no'} | {'y' if f['tlsh'] else 'n'} | {len(f['notableStrings'])} | {f['size']} |")
EOF
