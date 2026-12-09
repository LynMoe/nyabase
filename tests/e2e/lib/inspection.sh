#!/usr/bin/env bash
# Container inspector for the lab run (E2E_INSPECTION=0 skips all of it): the
# `inspector serve` process (own database, loopback listener), one run-scoped
# sensor per lab host and the analyzer image. Sourced by up.sh / down.sh.
#
#   sensor     static musl binary, from cargo when the pinned toolchain has the musl target,
#              else from tools/sensor/Dockerfile; copied to /var/tmp/nyabase-e2e-sensor-<run>-s<n>/
#              and run as the transient systemd unit of the same name. A remote host reaches the
#              inspector through its own `ssh -R` tunnel (sensor-tunnel-s<n>.pid).
#   inspector  packages/inspector/dist/cli.js serve, config in $RUN_DIR/inspector.yaml.
#   down       lib/lab-sweep.sh removes the unit and directory; down.sh stops the inspector,
#              the tunnels and drops the inspector database.

inspection_enabled() { [[ "${E2E_INSPECTION:-1}" != 0 ]]; }

inspector_db_name() { printf '%s_insp' "$DB_NAME"; }
inspector_db_url() { printf '%s/%s' "$E2E_PG_URL" "$(inspector_db_name)"; }

# Builds the inspector, the sensor binary ($RUN_DIR/nyabase-sensor) and the analyzer image.
build_inspection() {
  need_tools docker
  if [[ "${E2E_SKIP_BUILD:-0}" != 1 ]]; then
    (cd "$REPO_ROOT" && pnpm --filter @nyabase/inspector build)
  fi
  [[ -f "$REPO_ROOT/packages/inspector/dist/cli.js" ]] || die "packages/inspector/dist/cli.js is missing (set E2E_SKIP_BUILD=0)"
  local sysroot
  sysroot="$(cd "$REPO_ROOT" && rustc --print sysroot 2>/dev/null || true)"
  if [[ -d "$sysroot/lib/rustlib/x86_64-unknown-linux-musl" ]]; then
    log "building the sensor (musl, cargo)"
    (cd "$REPO_ROOT/tools" && cargo build --release --locked --target x86_64-unknown-linux-musl -p nyabase-sensor)
    cp "$REPO_ROOT/tools/target/x86_64-unknown-linux-musl/release/nyabase-sensor" "$RUN_DIR/nyabase-sensor"
  else
    log "building the sensor (docker, tools/sensor/Dockerfile)"
    local image="nyabase-sensor:e2e-$RUN_ID" cid
    docker build -q -f "$REPO_ROOT/tools/sensor/Dockerfile" -t "$image" "$REPO_ROOT/tools" >/dev/null
    cid="$(docker create "$image" x)"
    docker cp "$cid:/nyabase-sensor" "$RUN_DIR/nyabase-sensor" >/dev/null
    docker rm "$cid" >/dev/null
    docker rmi "$image" >/dev/null 2>&1 || true
  fi
  chmod 755 "$RUN_DIR/nyabase-sensor"
  log "building the analyzer image nyabase-analyzer:e2e"
  docker build -q -t nyabase-analyzer:e2e "$REPO_ROOT/tools/analyzer" >/dev/null
}

# Database, config and token of the inspector; the token is also the Backend's INSPECTOR_TOKEN.
prepare_inspector() {
  local token
  token="$(openssl rand -hex 32)"
  printf 'INSPECTOR_TOKEN=%s\n' "$token" >"$RUN_DIR/inspector.env"
  chmod 600 "$RUN_DIR/inspector.env"
  log "creating database $(inspector_db_name)"
  pg_admin -c "CREATE DATABASE \"$(inspector_db_name)\""
  cat >"$RUN_DIR/inspector.yaml" <<YAML
listen: { address: 127.0.0.1, port: ${E2E_INSPECTOR_PORT:-18480} }
publicUrl: http://127.0.0.1:${E2E_INSPECTOR_PORT:-18480}
databaseUrl: $(inspector_db_url)
backend: { url: "ws://$E2E_LISTEN_HOST:$E2E_BACKEND_PORT/ws/inspector" }
dataDir: $RUN_DIR/inspector-data
analyzer: { image: "nyabase-analyzer:e2e", docker: docker }
sensor: { intervalSeconds: ${E2E_SENSOR_INTERVAL:-10}, pendingIntervalSeconds: 10 }
evaluation: { intervalSeconds: 0 }
YAML
}

start_inspector() {
  local token
  token="$(sed -n 's/^INSPECTOR_TOKEN=//p' "$RUN_DIR/inspector.env")"
  start_detached inspector INSPECTOR_TOKEN="$token" \
    node "$REPO_ROOT/packages/inspector/dist/cli.js" serve --config "$RUN_DIR/inspector.yaml"
  local i port="${E2E_INSPECTOR_PORT:-18480}"
  for i in $(seq 1 60); do
    curl --silent --fail --max-time 2 "http://127.0.0.1:$port/healthz" >/dev/null 2>&1 && return 0
    run_owns_pid "$RUN_DIR/inspector.pid" || { tail -n 30 "$RUN_DIR/inspector.log" >&2; die "the inspector exited during startup"; }
    sleep 1
  done
  tail -n 30 "$RUN_DIR/inspector.log" >&2
  die "the inspector did not become healthy"
}

# One sensor per lab host: enroll with the token the gateway issued, then run as a transient unit.
start_sensors() {
  local idx var target name port url token
  port="${E2E_SENSOR_TUNNEL_PORT:-13902}"
  # shellcheck disable=SC1091
  source "$RUN_DIR/sensor-enroll.env"
  for idx in $E2E_SERVERS; do
    var="E2E_SERVER_${idx}_SSH"; target="${!var:-}"
    var="E2E_SERVER_${idx}_SENSOR_TOKEN"; token="${!var:-}"
    [[ -n "$token" ]] || die "no sensor enrollment token for server $idx"
    name="nyabase-e2e-sensor-$RUN_ID-s$idx"
    if [[ "$target" == local ]]; then
      url="http://127.0.0.1:${E2E_INSPECTOR_PORT:-18480}"
    else
      start_detached "sensor-tunnel-s$idx" ssh -N -o BatchMode=yes -o ExitOnForwardFailure=yes \
        -o ServerAliveInterval=15 -o ServerAliveCountMax=3 \
        -R "127.0.0.1:$port:127.0.0.1:${E2E_INSPECTOR_PORT:-18480}" "$target"
      sleep 2
      run_owns_pid "$RUN_DIR/sensor-tunnel-s$idx.pid" \
        || die "the sensor tunnel to $target did not come up (see $RUN_DIR/sensor-tunnel-s$idx.log)"
      url="http://127.0.0.1:$port"
    fi
    log "starting the sensor on $target (inspector $url)"
    lab_sh "$target" "rm -rf /var/tmp/$name && mkdir -m 700 /var/tmp/$name && cat >/var/tmp/$name/nyabase-sensor \
        && chmod 755 /var/tmp/$name/nyabase-sensor" <"$RUN_DIR/nyabase-sensor" \
      || die "cannot copy the sensor to $target"
    lab_sh "$target" "/var/tmp/$name/nyabase-sensor enroll --inspector $url --token '$token' \
        --credential-file /var/tmp/$name/credential >/dev/null \
      && systemd-run --quiet --collect --unit=$name --property=WorkingDirectory=/var/tmp/$name \
        /var/tmp/$name/nyabase-sensor run --inspector $url --credential-file /var/tmp/$name/credential \
        --interval ${E2E_SENSOR_INTERVAL:-10}" \
      || die "cannot enroll / start the sensor on $target"
  done
}

# Adds the inspection block to state.json.
record_inspection_state() {
  node -e '
    const fs = require("node:fs");
    const file = process.argv[1];
    const state = JSON.parse(fs.readFileSync(file, "utf8"));
    state.inspection = { enabled: true, sensorIntervalSeconds: Number(process.argv[2]) };
    fs.writeFileSync(file, JSON.stringify(state, null, 2) + "\n", { mode: 0o600 });
  ' "$RUN_DIR/state.json" "${E2E_SENSOR_INTERVAL:-10}"
}

bootstrap_inspection() {
  (
    cd "$E2E_DIR"
    set -a
    # shellcheck disable=SC1091
    source "$RUN_DIR/run.env"
    set +a
    node --import tsx lib/inspection-bootstrap.ts
  )
}
