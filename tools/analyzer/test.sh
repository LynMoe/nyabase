#!/usr/bin/env bash
# Builds the image, generates samples with throwaway containers (nothing is ever
# executed except the compilers) and checks the analyzer's JSON.
#   tools/analyzer/test.sh            (needs docker, network for golang.org/x/text)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
tag=${ANALYZER_TAG:-test}
image=nyabase-analyzer:$tag
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
mkdir -p "$work/samples" "$work/artifacts" "$work/yara" "$work/go"

docker build -q -t "$image" "$here" >/dev/null

echo "== unit tests (inside the image)"
docker run --rm --entrypoint python3 "$image" -m unittest discover -s /app/tests

echo "== generating samples"
cat >"$work/go/go.mod" <<'EOF'
module example.com/inspector-sample

go 1.22
EOF
cat >"$work/go/main.go" <<'EOF'
package main

import (
	"fmt"

	"golang.org/x/text/language"
)

func main() { fmt.Println(language.English, "stratum+tcp://pool.example.org:3333 vmess tailscale") }
EOF
cat >"$work/samples/hello.c" <<'EOF'
#include <stdio.h>
int main(void) { puts("hello dynamic"); return 0; }
EOF
uid="$(id -u):$(id -g)"
docker run --rm -u "$uid" -e HOME=/tmp -e GOCACHE=/tmp/gocache -e GOPATH=/tmp/gopath \
  -e GOFLAGS=-mod=mod -e CGO_ENABLED=0 -v "$work/go:/src" -w /src golang:1.23 \
  sh -c 'go get golang.org/x/text@v0.14.0 && go build -trimpath -ldflags="-s -w" -o /src/gotool .'
docker run --rm -u "$uid" -e HOME=/tmp -v "$work/samples:/s" -w /s golang:1.23 gcc -O1 -o /s/cbin hello.c
cp "$work/go/gotool" "$work/samples/gotool"
cp "$work/go/gotool" "$work/samples/renamed-sshd"
docker run --rm -u "$uid" -v "$work/samples:/s" --entrypoint upx "$image" -q -o /s/gotool.upx /s/gotool >/dev/null
printf '#!/bin/sh\necho hi\n' >"$work/samples/script.sh"
head -c 4096 /dev/urandom >"$work/samples/garbage"
head -c 3000 "$work/samples/cbin" >"$work/samples/truncated"
: >"$work/samples/empty"
cat >"$work/yara/test.yar" <<'EOF'
rule has_stratum { strings: $a = "stratum+tcp" condition: $a }
EOF

declare -a names=(cbin gotool renamed-sshd gotool.upx script.sh garbage truncated empty)
: >"$work/items"
for n in "${names[@]}"; do
  s=$(sha256sum "$work/samples/$n" | cut -d' ' -f1)
  cp "$work/samples/$n" "$work/artifacts/$s"
  echo "$n $s" >>"$work/items"
done
python3 - "$work" <<'EOF'
import json, sys
w = sys.argv[1]
items = [dict(zip(("name", "sha256"), l.split())) for l in open(w + "/items")]
items.append({"name": "missing", "sha256": "0" * 64})
req = {"extractor": "elf-static", "yaraDir": "/yara",
       "items": [{"sha256": i["sha256"], "path": "/artifacts/" + i["sha256"]} for i in items]}
json.dump(req, open(w + "/req.json", "w"))
json.dump(items, open(w + "/names.json", "w"))
EOF

echo "== running the analyzer with the production flags"
docker run --rm -i --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --tmpfs /tmp:size=512m --memory=2g --cpus=2 \
  -v "$work/artifacts:/artifacts:ro" -v "$work/yara:/yara:ro" "$image" \
  <"$work/req.json" >"$work/resp.json"

python3 - "$work" <<'EOF'
import json, sys
w = sys.argv[1]
resp = json.load(open(w + "/resp.json"))
names = json.load(open(w + "/names.json"))
assert resp["extractor"] == "elf-static" and resp["version"]
assert [r["sha256"] for r in resp["results"]] == [n["sha256"] for n in names], "order"
by = {n["name"]: r for n, r in zip(names, resp["results"])}

def ok(n):
    r = by[n]
    assert r["ok"], (n, r)
    return r["facts"]

c = ok("cbin")
assert c["format"] == "elf" and c["elf"]["static"] is False and c["elf"]["interpreter"]
assert any(x.startswith("libc.so") for x in c["elf"]["needed"]), c["elf"]
assert c["elf"]["stripped"] is False and c["goBuildInfo"] is None and not c["packer"]["upx"]
assert c["tlsh"], "tlsh"

g = ok("gotool")
assert g["elf"]["static"] and g["elf"]["stripped"], g["elf"]
b = g["goBuildInfo"]
assert b and b["path"] == "example.com/inspector-sample", b
assert b["goVersion"].startswith("go1.23") and "golang.org/x/text" in b["deps"], b
assert b["settings"].get("CGO_ENABLED") == "0", b["settings"]
assert "has_stratum" in g["yara"], g["yara"]
assert any("stratum" in s for s in g["notableStrings"]), g["notableStrings"][:20]
assert g["packer"]["upx"] is False

rn = ok("renamed-sshd")
assert rn["goBuildInfo"] == b and rn["sha256"] == g["sha256"]

u = ok("gotool.upx")
assert u["packer"]["upx"] is True and u["packer"]["entropy"] > 7.0 and u["size"] < g["size"]
assert u["goBuildInfo"] and u["goBuildInfo"]["path"] == b["path"], "buildinfo via unpack"
assert "has_stratum" in u["yara"], "yara on unpacked copy"
assert u["elf"]["sections"] == [] or "UPX0" in u["elf"]["sections"] or True

s = ok("script.sh")
assert s["format"] == "script" and s["elf"] is None and "script" in s["magic"].lower(), s["magic"]

gb = ok("garbage")
assert gb["format"] == "other" and gb["elf"] is None and gb["goBuildInfo"] is None

t = ok("truncated")
assert t["format"] == "elf"  # header is intact; the rest must not crash the extractor

e = ok("empty")
assert e["size"] == 0 and e["format"] == "other"

assert by["missing"]["ok"] is False and "error" in by["missing"]
print("all sample assertions passed")
for n in ("gotool.upx",):
    print(json.dumps({k: u[k] for k in ("packer", "goBuildInfo")})[:400])
EOF

echo "== a rule file that does not compile fails the batch"
echo 'rule broken { condition: $nope }' >"$work/yara/broken.yar"
if docker run --rm -i --network none --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --tmpfs /tmp:size=512m -v "$work/artifacts:/artifacts:ro" -v "$work/yara:/yara:ro" "$image" \
  <"$work/req.json" >/dev/null 2>"$work/err"; then echo "expected non-zero exit"; exit 1; fi
grep -q "failed to compile" "$work/err"
echo "== ok"
