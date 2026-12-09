#!/usr/bin/env bash
# Installs nyabase-sensor as a systemd service. Idempotent: re-running updates the binary and unit, and
# enrolls only when there is no credential yet (or with --reenroll). Must run as root.
set -euo pipefail

usage() {
  cat >&2 <<'EOF'
Usage: install.sh --inspector URL [--token nyie.…] [--ca FILE] [--binary FILE] [--reenroll]
  --inspector URL   https:// address of the inspector (http:// only for 127.0.0.1 / ::1)
  --token T         one-time enrollment token; needed on the first run
  --ca FILE         PEM CA that signed the inspector's certificate (replaces the built-in web roots)
  --binary FILE     static nyabase-sensor binary (default: ./nyabase-sensor next to this script)
  --reenroll        enroll again even if a credential exists
EOF
  exit 2
}

if [[ "$(id -u)" -ne 0 ]]; then
  echo "install.sh: must run as root" >&2
  exit 1
fi

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
inspector="" token="" ca="" binary="$here/nyabase-sensor" reenroll=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --inspector) inspector="${2:?}"; shift 2 ;;
    --token) token="${2:?}"; shift 2 ;;
    --ca) ca="${2:?}"; shift 2 ;;
    --binary) binary="${2:?}"; shift 2 ;;
    --reenroll) reenroll=1; shift ;;
    *) usage ;;
  esac
done
[[ -n "$inspector" ]] || usage
[[ -x "$binary" ]] || { echo "install.sh: $binary is not an executable file" >&2; exit 1; }

state=/var/lib/nyabase-sensor
credential="$state/credential"
conf=/etc/nyabase-sensor

if ! id -u nyabase-sensor >/dev/null 2>&1; then
  useradd --system --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin nyabase-sensor
fi

install -m 0755 "$binary" /usr/local/bin/nyabase-sensor
install -d -m 0755 "$conf"
install -d -m 0700 -o nyabase-sensor -g nyabase-sensor "$state"

extra=""
if [[ -n "$ca" ]]; then
  install -m 0644 "$ca" "$conf/ca.pem"
fi
if [[ -f "$conf/ca.pem" ]]; then
  extra="--ca $conf/ca.pem"
fi
{
  echo "NYABASE_SENSOR_INSPECTOR=$inspector"
  echo "NYABASE_SENSOR_EXTRA=\"$extra\""
} >"$conf/env"
chmod 0644 "$conf/env"

if [[ ! -s "$credential" || "$reenroll" -eq 1 ]]; then
  [[ -n "$token" ]] || { echo "install.sh: --token is required to enroll" >&2; exit 1; }
  enroll_args=(enroll --inspector "$inspector" --token "$token" --credential-file "$credential")
  [[ -z "$extra" ]] || enroll_args+=(--ca "$conf/ca.pem")
  runuser -u nyabase-sensor -- /usr/local/bin/nyabase-sensor "${enroll_args[@]}"
else
  echo "install.sh: credential exists, not enrolling again (use --reenroll to replace it)"
fi

install -m 0644 "$here/nyabase-sensor.service" /etc/systemd/system/nyabase-sensor.service
systemctl daemon-reload
systemctl enable nyabase-sensor.service
systemctl restart nyabase-sensor.service
systemctl --no-pager --lines=5 status nyabase-sensor.service || true
