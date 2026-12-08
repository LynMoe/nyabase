#!/usr/bin/env bash
# Download the evaluation corpus (never executed) into $CORPUS_DIR
# (default /root/nyabase/.local/inspector/corpus), optionally only given families.
#   corpus/fetch.sh [family...]     GITHUB_TOKEN raises the API rate limit.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
exec python3 -I "$here/fetch.py" "$@"
