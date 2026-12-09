# Nyabase production control plane

The deployment is one Backend process (HTTP API, `/ws/*` gateways and
background workers) over PostgreSQL as the authoritative control-plane database
and VictoriaMetrics Single for metrics. Short-lived state (console sessions)
lives in Backend memory and is lost on restart. Workloads run
as Incus system containers; Compose is only the control-plane infrastructure and
smoke-test boundary.

The Backend never connects to an Incus server. Each server runs `nyabase-agent`,
which dials the Backend over WebSocket, fronts the local Incus unix socket behind
a fixed policy, and supplies host metrics. Durable desired state, intents, and
reconciliation claims remain in PostgreSQL.

## Prepare

Run these commands from `deploy/`:

```bash
cp .env.example .env
cp config.example.yaml config.yaml
chmod 0600 .env
sudo chown 10001:10001 config.yaml
sudo chmod 0400 config.yaml
```

Replace every `CHANGE_ME` value in `.env` (and keep matching passwords in the
YAML connection URLs). `POSTGRES_PASSWORD` is the PostgreSQL superuser's
(`postgres`) and `NYABASE_DB_PASSWORD` the Backend role's (`nyabase`); the
password in `DATABASE_URL` must be `NYABASE_DB_PASSWORD` (see **Database
roles**). Percent-encode reserved URI characters in connection URLs.
`config.example.yaml` does **not** use `CHANGE_ME` for boot secrets:
`auth.jwtSecret`, `ssh.keyEncryptionSecret`, `http.proxyToken`, and
`ssh.proxyToken` are empty strings. Empty values fail closed at production
boot; copy the example and fill them before `up`. See **Boot secrets, TLS
edge, and proxies** below. `config.yaml` is listed in `.gitignore`.
The Backend runs as UID/GID `10001:10001`; a root-owned mode-0600 bind-mounted
configuration is unreadable to it. Keep the file owned by `10001:10001` with
mode 0400, or use a deployment secret mechanism that presents the file
read-only to that identity. Production Backend boot also asserts that the
file is owned by the process uid and is not group/other-readable (mode
`0400` or `0600` with no `0o077` bits). Compose cannot chmod the host
bind-mount; set the mode on the host before `docker compose up`.

Set `NYABASE_VERSION` in `.env` to the release being installed (for example
`git describe --tags --always` of the checkout): the Backend image is built as
`nyabase-backend:<NYABASE_VERSION>`, and every release keeps its own tag so a
rollback starts the previous image instead of rebuilding it (see
**Upgrades**). Validate, build, and start:

```bash
docker compose --env-file .env config --quiet
docker compose --env-file .env build backend
docker compose --env-file .env up -d
docker compose --env-file .env ps
```

The Backend is published only on `127.0.0.1:3001`; the public entrypoint is
the TLS edge described below. VictoriaMetrics and PostgreSQL have no
host-published port: VictoriaMetrics' HTTP API, including its admin endpoints
(deleting series, snapshots), has no authentication, so only the Backend
reaches it over the internal `telemetry` network.

The Backend starts after healthy PostgreSQL and after the one-shot
`postgres-app-role` service has created or checked its database role (see
**Database roles**). PostgreSQL and VictoriaMetrics retain service
healthchecks; the Backend does not wait for VictoriaMetrics and
buffers unsent samples in a bounded in-memory queue.

Useful probes:

```bash
curl --fail http://127.0.0.1:3001/api/health/live
curl --fail http://127.0.0.1:3001/api/health/ready
docker compose --env-file .env exec victoriametrics \
  wget --quiet --output-document=- http://127.0.0.1:8428/health
```

Before opening the installation to users, go through the **Launch
checklist** at the end of this section.

`/api/health/live` proves only that the Backend process is alive.
`/api/health/ready` also proves exact PostgreSQL schema readiness. VictoriaMetrics
failure must not make the Backend unready; metric queries degrade independently.
Readiness is held closed until the control-plane process is accepting traffic
and is closed again before dependency shutdown. Its database check borrows a
connection from the request pool, so concurrent probes share one check and the
verdict is reused for one second. The probes are for local monitoring only;
the TLS edge example below does not expose `/api/health/` publicly.
Administrators can query `/api/admin/metrics/runtime` for aggregate
PostgreSQL pool pressure and bounded telemetry queue health;
the response intentionally contains no SQL, keys, identities, or raw errors.

### Launch checklist

- [ ] The Backend runs as the non-superuser `nyabase` (**Database roles**): no
      `Connected to PostgreSQL as a superuser` line in its log.
- [ ] `NYABASE_VERSION` names the release, and the CPU ceilings fit the host
      (**Capacity**).
- [ ] The TLS edge is the only public entrypoint and `TRUSTED_PROXIES` matches
      it (**TLS edge**).
- [ ] `config.yaml` and `.env` are kept in a secret store separate from the
      backups (**Secrets are not in the backup**).
- [ ] `nyabase-backup.timer` is enabled, its upload command copies every
      archive off the host, a failed run or an archive older than a day
      alerts, and one restore drill from an off-host copy has passed
      (**Scheduled backups**, **Restore drills**).

## Boot secrets, TLS edge, and proxies

### Required YAML secrets

These four fields gate production boot. They are empty in `config.example.yaml`
(not `CHANGE_ME`). Empty values fail closed. Generate four independent secrets;
do not reuse one value across fields:

```bash
openssl rand -hex 32   # auth.jwtSecret (>= 32 characters)
openssl rand -hex 32   # ssh.keyEncryptionSecret
openssl rand -hex 32   # http.proxyToken
openssl rand -hex 32   # ssh.proxyToken
```

- `auth.jwtSecret`: at least 32 characters.
- `ssh.keyEncryptionSecret`: dedicated secret of at least 32 characters that
  differs from `auth.jwtSecret` (production refuses to start otherwise). It
  encrypts the SSH proxy host key, every user's container host CA key and
  every HTTP domain pool's TLS private key in the database, so a restored
  database is only fully usable with it. Keep it, like the other secrets, in a
  secret store apart from the database backups (**Secrets are not in the
  backup**), and never rotate it in place (there is no re-encryption). See
  **Lost `ssh.keyEncryptionSecret`** under the backup contract.
- `http.proxyToken` and `ssh.proxyToken`: 32–1024 character ASCII using only
  letters, digits, `_`, or `-`. `openssl rand -hex 32` is valid. The HTTP and
  SSH WebSocket handlers refuse to start with an empty token.
- `inspector.token` (`INSPECTOR_TOKEN`): same format, but optional.
  The container inspector connects in to `/ws/inspector` with it; empty leaves
  the endpoint closed and `/api/admin/inspection/*` answers 503
  `INSPECTOR_UNAVAILABLE`.

`runtime.nodeEnv` (`NODE_ENV`) defaults to `production`: an unset value gets the
production checks above. The insecure development fallbacks (a built-in JWT
secret, `admin123`, key encryption reusing the JWT secret) apply only when
`NODE_ENV` is explicitly `development` or `test`; never set either in a
deployment.

With `auth.adminInitPassword` empty, the first production boot creates the
`admin` account with a random password and prints it **once**, at that first
boot only and whatever `server.logLevel` is, written straight to the Backend's
stderr after a `[nyabase] Created the administrator account "admin" with a
generated password:` line
(`docker compose --env-file .env logs backend | grep -A1 'generated password'`).
Later boots never print it again, so capture it before the log rotates. Sign in
and change it immediately, then treat the log line as a leaked secret (rotate
the log or restrict who can read it).

### TLS edge

The Backend speaks plain HTTP and must never be reachable from outside the
host. A TLS-terminating reverse proxy (nginx, Caddy, HAProxy, …) is the only
public entrypoint and forwards everything to the Backend:

- the panel (`/`) and the API (`/api/*`);
- the WebSocket paths, which need `Upgrade` forwarding and a long idle timeout:
  `/ws/agent` and `/ws/agent/stream` (host agents), `/ws/ssh-proxy` and
  `/ws/http-proxy` (proxy control links), and `/ws/console` (browser
  consoles). The Backend destroys upgrades on any other path.

Keep the Backend on loopback:

- Compose already publishes it only on `127.0.0.1:3001`; run the reverse proxy
  on the same host. Inside the container it listens on `0.0.0.0`.
- Outside Compose `server.listenAddress` (`LISTEN_ADDRESS`) defaults to
  `127.0.0.1`; listening anywhere else must be set explicitly (`0.0.0.0`).

Set `server.trustedProxies` (`TRUSTED_PROXIES`) to the address the Backend sees
the reverse proxy connect from. Without it every client appears to share the
proxy's address, so one client exhausting the per-address login limit blocks
sign-in for everyone; the Backend logs a warning the first time it sees an
`X-Forwarded-For` while no proxy is trusted. Use `loopback` for a non-Compose
Backend on the same host. Under Compose, Docker forwards the loopback publish
from the `edge` bridge's own address, not `127.0.0.1`. Compose pins that
network to `EDGE_SUBNET` (default `172.30.250.0/24`) and trusts its first
address (`172.30.250.1`) by default; if the range collides with a host network,
change `EDGE_SUBNET` and `TRUSTED_PROXIES` together in `deploy/.env`. The proxy
must overwrite, not append to, an inbound `X-Forwarded-For`.

Do not put tenant HTTP domain pools under the panel's registrable domain
(for example the panel at `panel.example.com` and tenant sites at
`*.apps.example.com`). The refresh cookie is `__Host-` scoped so a tenant page
cannot plant one for the panel, but same-site tenant pages still count as the
panel's site for `SameSite` and share every other parent-domain cookie.

Minimal nginx shape (certificate handling is the operator's):

```nginx
map $http_upgrade $connection_upgrade { default upgrade; '' close; }

server {
    listen 443 ssl;
    server_name nyabase.example.com;
    ssl_certificate     /etc/nginx/tls/nyabase.crt;
    ssl_certificate_key /etc/nginx/tls/nyabase.key;

    location / {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
    }

    location /ws/ {
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header Upgrade $http_upgrade;
        proxy_set_header Connection $connection_upgrade;
        proxy_buffering off;
        proxy_read_timeout 1h;
        proxy_send_timeout 1h;
    }

    # Container script file uploads (raw bytes, up to 16 MiB each).
    location = /api/admin/container-scripts/blobs {
        client_max_body_size 17m;
        proxy_pass http://127.0.0.1:3001;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
        proxy_set_header X-Forwarded-Proto https;
    }

    # Unauthenticated probes; readiness queries PostgreSQL. Monitoring on this
    # host uses http://127.0.0.1:3001/api/health/* directly. Case-insensitive,
    # because the Backend routes /API/Health/ready like /api/health/ready.
    location ~* ^/api/health(/|$) {
        # allow 192.0.2.10;   # an external monitoring host, if there is one
        deny all;
        proxy_pass http://127.0.0.1:3001;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-For $remote_addr;
    }
}
```

Nothing outside the host needs the health probes: Compose, agents and proxies
never call them through the edge. The Backend also serves the bundled panel:
hashed files under `/assets/` with `Cache-Control: public, max-age=31536000,
immutable`, and `index.html` with `no-cache`, so a redeploy is picked up on the
next page load. Do not add edge caching rules that override these. A missing
`/assets/*` file is a plain 404 (never `index.html`); an open tab that hits one
after a redeploy reloads itself once.

Agents and proxies refuse to start on a plaintext Backend URL unless the
Backend host is loopback (`localhost`, `127.0.0.0/8`, `::1`):

- `nyabase-agent`: `NYABASE_BACKEND_URL` must be `https://…`.
- SSH and HTTP proxies: `NYABASE_BACKEND_WS` must be `wss://…`.

Each accepts `NYABASE_BACKEND_CA_FILE` (PEM) for a private CA, which also
requires the TLS scheme. The Rust proxies trust only that bundle when it is set
and the bundled public roots otherwise.

### SSH and HTTP proxies

SSH and HTTP proxies are independent binaries in the `tools/` cargo workspace
(`tools/ssh-proxy`, `tools/http-proxy`, shared code in `tools/proxy-common`).
They are not Compose services. Prefer installing them on a host or netns
that can reach both the Backend WebSocket and the guest LAN; do not add them
to the default Compose file.

`deploy/install-proxy.sh ssh|http` does all of the steps below for one proxy
from a checkout (as root): it builds with cargo (or installs `--binary FILE`),
installs the binary and unit, creates `/etc/nyabase/<kind>-proxy.env` from the
example only once (and then stops, so you can edit it), and on later runs
replaces the binary and unit and restarts the service, failing loudly with the
journal if it does not stay up. The Rust toolchain is pinned in the
repository's `rust-toolchain.toml`; rustup applies (and on first use
installs) it only when cargo runs from inside the checkout, because it looks
for that file from the working directory, not from `--manifest-path`. The
manual equivalent, from the checkout root:

```bash
cargo build --release --locked --manifest-path tools/Cargo.toml
sudo install -m 0755 tools/target/release/nyabase-ssh-proxy /usr/local/bin/
sudo install -m 0755 tools/target/release/nyabase-http-proxy /usr/local/bin/
sudo install -d -m 0755 /etc/nyabase   # the proxy user must read a CA file kept here
sudo install -m 0600 deploy/ssh-proxy.env.example /etc/nyabase/ssh-proxy.env
sudo install -m 0600 deploy/http-proxy.env.example /etc/nyabase/http-proxy.env
# edit both files: NYABASE_BACKEND_WS and the proxy tokens
sudo install -m 0644 deploy/nyabase-ssh-proxy.service deploy/nyabase-http-proxy.service \
  /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now nyabase-ssh-proxy nyabase-http-proxy
```

Both units run as a transient unprivileged user (`DynamicUser`) with
`LimitNOFILE=65536`, `Restart=always`, and the same filesystem hardening as
`nyabase-agent.service`. The HTTP proxy holds only `CAP_NET_BIND_SERVICE`, so it
can listen on `:80`/`:443` without root; the SSH proxy holds no capability. If
the TLS edge for the panel runs on the same host, give the two different
addresses for `:443`.

Environment (`/etc/nyabase/*.env`; defaults in parentheses, ranges are
enforced at start-up):

| Variable | Proxy | Default / range |
| --- | --- | --- |
| `NYABASE_BACKEND_WS` | both | `ws://127.0.0.1:3000/ws/{ssh,http}-proxy`; set `wss://<panel host>/ws/ssh-proxy` or `/ws/http-proxy` |
| `NYABASE_BACKEND_CA_FILE` | both | unset (bundled public roots) |
| `SSH_PROXY_TOKEN` / `SSH_PROXY_TOKEN_FILE` | SSH | required, one of the two; same value as `ssh.proxyToken` |
| `HTTP_PROXY_TOKEN` / `HTTP_PROXY_TOKEN_FILE` | HTTP | required, one of the two; same value as `http.proxyToken` |
| `NYABASE_SSH_LISTEN` | SSH | `0.0.0.0:2222` |
| `NYABASE_SSH_MAX_CONNECTIONS` | SSH | `512` (1–1024) |
| `NYABASE_SSH_MAX_CONNECTIONS_PER_IP` | SSH | `16` (1–1024), per IPv4 address / IPv6 `/64` |
| `NYABASE_SSH_MAX_CONNECTIONS_PER_IPV6_48` | SSH | `64` (1–1024), all `/64`s of one IPv6 `/48` together |
| `NYABASE_SSH_MAX_PREAUTH_CONNECTIONS` | SSH | `128` (1–`NYABASE_SSH_MAX_CONNECTIONS`), not yet authenticated |
| `NYABASE_SSH_AUTH_TIMEOUT_MS` | SSH | `30000` (1000–600000), accept to successful auth |
| `NYABASE_SSH_CONTROL_HOLD_MS` | SSH | `300000` (180000–600000) |
| `NYABASE_SSH_PROXY_PROTOCOL_TRUSTED` | SSH | unset = nobody; comma-separated addresses / CIDR networks whose PROXY header (v1 or v2) names the client |
| `NYABASE_HTTP_LISTEN` | HTTP | `0.0.0.0:8080` (the example uses `:80`) |
| `NYABASE_HTTPS_LISTEN` | HTTP | unset = HTTPS off (the example uses `:443`) |
| `NYABASE_HTTP_MAX_CONNECTIONS` | HTTP | `4096` (1–65536) |
| `NYABASE_HTTP_MAX_CONNECTIONS_PER_IP` | HTTP | `64` (1–65536), per IPv4 address / IPv6 `/64` |
| `NYABASE_HTTP_MAX_CONNECTIONS_PER_IPV6_48` | HTTP | `256` (1–65536), all `/64`s of one IPv6 `/48` together |
| `NYABASE_HTTP_MAX_PENDING_CONNECTIONS` | HTTP | `1024` (1–`NYABASE_HTTP_MAX_CONNECTIONS`), in TLS handshake or before a full request head |
| `NYABASE_HTTP_MAX_CONNECTIONS_PER_CONTAINER` | HTTP | `512` (1–`NYABASE_HTTP_MAX_CONNECTIONS`), per upstream container, all its hostnames together, WebSockets included; over it the client gets a 503 |
| `NYABASE_HTTP_MAX_CONNECTIONS_PER_IP_PER_CONTAINER` | HTTP | the smaller of the per-IP and per-container caps (`64`), also its maximum (1–that value); one IPv4 address / IPv6 `/64` to one container; over it that client gets a 503. Lower it only to keep a few clients from filling one site |
| `NYABASE_HTTP_MAX_CONNECTIONS_PER_OWNER` | HTTP | `1024` (the per-container cap–`NYABASE_HTTP_MAX_CONNECTIONS`), all of one user's containers together; over it the client gets a 503 |
| `NYABASE_HTTP_BODY_DEADLINE_MS` | HTTP | `30000` (1000–3600000), whole request body |
| `NYABASE_HTTP_IDLE_TIMEOUT_MS` | HTTP | `120000` (1000–86400000), ordinary request with no bytes either way |
| `NYABASE_HTTP_RESPONSE_LIFETIME_MS` | HTTP | `1800000` (1000–86400000), whole ordinary response, counted from the end of the request body |
| `NYABASE_HTTP_UPGRADED_IDLE_MS` | HTTP | `3600000` (1000–86400000), no bytes either way |
| `NYABASE_HTTP_CONTROL_HOLD_MS` | HTTP | `300000` (0–600000; `0` clears routes immediately) |

HTTPS domain pools take a wildcard certificate whose `subjectAltName` covers
the pool's `*.domain` (the subject CN alone is not enough), as an X.509 v3
certificate with an RSA 2048–4096, ECDSA P-256/P-384, or Ed25519 key, the key
types the proxy can load. The Backend refuses anything else at upload and
stores the key re-encoded as PKCS#8.

Domain pools must be disjoint: a pool whose domain equals, contains or lies
under another pool's (`*.example.com` next to `*.a.example.com`) is refused
(`HTTP_PROXY_DOMAIN_POOL_OVERLAP`), because a user of the outer pool could
bind `a.example.com`, a parent domain of every site in the inner pool, and set
cookies they all receive. Likewise a binding hostname that is any pool's
domain or a parent of it is refused (`HTTP_PROXY_HOSTNAME_COVERS_DOMAIN_POOL`).
Tenants of one pool still share its parent domain, so for cookie isolation
between tenants list the pool's domain in the Public Suffix List or give each
tenant group its own registrable domain.

Disabling a pool stops routing its bindings and refuses new hostnames under
it; its existing bindings stay, can still be pointed at another container or
port or deleted, and are served again once the pool is re-enabled. These
rules apply when a hostname is claimed: a binding edited without changing its
hostname keeps it even if its pool was disabled or a newer pool now lies
under it.

A token file must be a regular file (not a symlink) readable only by the
service user; with `DynamicUser` deliver it through a `LoadCredential=` drop-in
rather than a root-owned path. Per-IP limits bucket IPv6 clients per `/64`
and additionally cap each `/48`; IPv4-mapped addresses count as IPv4.
WebSocket and other upgraded connections count against every HTTP limit. A
connection over a limit is closed immediately. Every new connection also
takes a pre-auth (SSH: until public-key authentication succeeds) or pending
(HTTP: until the request head is read, including the TLS handshake) slot, a
smaller pool than the total, so unauthenticated sockets cannot crowd out
established sessions. While that pool has room nothing else limits pending
connections: a source may have its whole per-IP (and per-`/48`) total
pending at once, so a team behind one NAT, an `ssh -J` or ansible fan-out
from one address, or a browser opening many connections is never refused
for being unauthenticated. Only a full pool is shared fairly: a new
connection from a source (IPv4 address or IPv6 `/48`) holding at least two
fewer pending slots than the heaviest source evicts that source's oldest
pending connection instead of being refused; the evicted connection is closed
at once. Holding a full pool against fresh clients therefore takes as many
distinct sources as there are pending slots. The SSH proxy counts refusals
and evictions in `ssh_proxy_connections_total` (`rejected_preauth_limit`,
`closed_preauth_evicted`). The SSH authentication deadline is independent of the
600 s session inactivity timeout. These are environment settings only, not
YAML or panel settings. A transient `accept()` failure (descriptor
exhaustion, `ECONNABORTED`, `ENOBUFS`) is logged and retried with a short
backoff (5 ms doubling to 1 s); it does not restart the proxy.

**Client addresses behind a relay.** The SSH proxy limits and records
(connection history, refusals) by client address. A router that only
port-forwards (DNAT) keeps the client's address, so nothing needs
configuring. A hop that replaces it (a TCP relay such as frp, nginx
`stream`, haproxy or a load balancer, or a router that also masquerades)
makes every client look like that hop, sharing one per-IP limit; have it send
a PROXY protocol header (frp `transport.proxyProtocolVersion = "v2"`, nginx
`proxy_protocol on;`, haproxy `send-proxy-v2`) and list its address in
`NYABASE_SSH_PROXY_PROTOCOL_TRUSTED`. Only connections from those addresses
are read for a header, so no other client can claim an address; a trusted
address may also connect without one (a LAN client inside a trusted range)
and is then its own client. v2 `LOCAL` and v1 `UNKNOWN` (health checks) keep
the relay's address. A malformed header, or one not completed within 3 s,
closes the connection, counted as `proxy_header_invalid`; header reads in
flight are capped at `NYABASE_SSH_MAX_PREAUTH_CONNECTIONS`. Inside the
container sshd still sees the proxy host's address (the proxy is a jump host
and opens its own TCP connection), so the panel's connection history is where
the client address shows.

**Reaching containers by name.** The proxy authenticates by public key
alone; the jump login only labels the session. A `direct-tcpip` target is
either a container's routed IP or its name, bare (`work`) or with the host
suffix `ssh.proxyHostSuffix` (default `nya`, so `work.nya`), and a name is
looked up only among the key holder's own containers. Container names are
therefore unique per owner, ignoring case (and still per server). Every
container's SSH card has a 快速连接 tab (`ssh <name>.<suffix>`) whose
配置说明 is a one-time `~/.ssh/config` block (`Host *.<suffix>` with
`ProxyJump <user>@<line host>:<port>`) plus `known_hosts` lines: the proxy's
host key under every line's address and `@cert-authority *.<suffix> <the
user's host CA>`. After that `ssh root@work.nya` works for every current and
future container with strict host key checking and no fingerprint prompt.

**Lines.** The addresses users reach the proxy by are *lines*, managed by
admins under SSH 代理 → 线路 (`/admin/ssh-proxy/lines`): a name (自动, 校园网,
广州…), a public host and port that end up at `NYABASE_SSH_LISTEN`, and an
optional hint, in an order the admin sets. Every container's SSH card shows one
`ssh -J` tab per line, in that order, with the hint under its command; the
one-time setup goes through the line the user picks there (the first by
default). Without a line users cannot reach their containers, and the live
tab says so. Lines replaced the `ssh.proxyPublicHost` / `ssh.proxyPublicPort`
settings in migration 000002: an address stored in the settings became the
line `默认`, and the keys are now ignored in YAML and the environment, so
check 线路 after upgrading a deployment that set them only through
`SSH_PROXY_PUBLIC_HOST`. Deleting or re-addressing a line breaks the
ssh_config and known_hosts lines users copied for it.

**Container host certificates.** Every user has their own Ed25519 host CA
(`interaction.ssh_host_authorities`, private key encrypted with
`ssh.keyEncryptionSecret`); it signs only that user's containers, so one
user's container named `work` can never present a certificate another user's
known_hosts accepts. While a container's sshd is up, the reconciler writes
`/etc/ssh/ssh_host_ed25519_key-cert.pub` (principals `<name>.<suffix>` and
`<name>`, valid forever) and `/etc/ssh/sshd_config.d/50-nyabase-host-certificate.conf`,
checks the result with `sshd -t` (removing its drop-in if sshd refuses it) and
reloads sshd. This is best effort: an image without an Ed25519 host key or
without `Include /etc/ssh/sshd_config.d/*.conf` gets no certificate and users
fall back to trust-on-first-use; the reconciler logs why. Changing the host
suffix re-signs every container and breaks the ssh_config and known_hosts
lines users already copied; rotating the proxy host key breaks the proxy line.
Choose a suffix that is not a real domain covering the proxy's own public
host: `Host *.<suffix>` would then match the jump host itself.

**Guest authorized_keys.** The platform owns only a marked block at the end of
the login user's `authorized_keys` (`# >>> nyabase: platform SSH keys …` to
`# <<< nyabase <<<`); lines the user adds outside it are kept. The block holds
the owner's current keys and is removed when they have none.

**Snapshot size.** The proxy snapshot carries only users, containers, servers
and images behind at least one routable SSH route, and has a hard cap of
4 MiB. A build that fails (over the cap, or a database error) sends nothing:
the proxies keep the previous snapshot (new containers and keys stop taking
effect) only until its lease (`ssh.proxySnapshotStaleMs`, 120–300 s) runs
out, and then fail closed: every Jump session ends and every login is
refused until a build succeeds. The Backend never re-sends the old snapshot
with a fresh lease, because that would let a revocation outlive the lease.
It retries on every change and every renewal tick (a third of the lease, at
most 60 s) and logs each failure at error level with the time the proxies
will fail closed. The admin SSH proxy page shows the last build's size
against the cap, warns from 75%, and shows the error of a failed build, a
missing public address, and proxies behind the latest generation. Because
users without a reachable container are left out, their login attempts are
audited as `public_key_rejected`, the same as an unknown key.

**SSH logins.** The SSH login must be 1–256 printable ASCII bytes; anything
else is refused before any key lookup and audited as `invalid_login` without
the login text. The proxy's journal records every attempt; the Backend log
records each successful login (`SSH proxy audit action=login ok=true
user=…`) but only one line a minute summing refused attempts by reason
(`SSH proxy refused N login attempt(s) since the last summary: …`), without
the client-chosen usernames, so internet scanning cannot rotate the capped
container log. The once-per-second status report caps its per-connection
details at 1024 entries / 512 KiB; connections beyond that are counted in
`omittedConnections` (and in `activeConnections`) but not listed. Each
`direct-tcpip` bridge is revalidated against every new snapshot on its own: a
bridge whose container route is revoked is closed, the connection and its
other bridges stay. A route bound by a jump-format login (`user.container`)
still ends the whole connection when revoked.

**HTTP request handling.** The HTTP proxy is the public edge, so it never
trusts client forwarding headers: incoming `Forwarded`, `X-Real-IP`, every
`X-Forwarded-*` header and the CDN client-address headers (`True-Client-IP`,
`CF-Connecting-IP`, `X-Client-IP`, `Client-IP`, `Fastly-Client-IP`,
`X-Cluster-Client-IP`) are removed, with `_` and `.` treated as `-` (so
`X_Forwarded_For`, `X.Forwarded.For` and `X-Real_IP` are removed too, as are
such spellings of `Content-Length`, `Transfer-Encoding`, `Keep-Alive`,
`Proxy-Connection` and `Sec-WebSocket-*`; other names with `_` or `.` pass
unchanged), and the upstream receives
`X-Forwarded-For` and `X-Real-IP` (the client socket address; IPv4-mapped
IPv6 shown as IPv4), `X-Forwarded-Proto` (`http` or `https` by listener) and
`X-Forwarded-Host` (the client's `Host`). Do not put another proxy in front of
it unless that hop is changed to pass the client address some other way;
behind one, every request would appear to come from it. The request line must
be exactly `method SP target SP HTTP/1.x` with single spaces and a visible-ASCII
target (`/…` or `*`; non-ASCII must be percent-encoded), otherwise `400`. Each connection
carries exactly one request (`Connection: close` upstream, no upstream reuse).
Request bodies are capped at 16 MiB. `Expect: 100-continue` is answered by the
proxy itself (after the route resolves and the upstream connects) and is not
forwarded; any other expectation is a 400. `Transfer-Encoding: chunked`
request bodies are accepted only as exactly `chunked` on HTTP/1.1, without
`Content-Length`, and are decoded strictly and re-chunked to the upstream
(chunk extensions and trailers dropped); malformed framing or bytes after the
final chunk get a 400 and the upstream never receives a complete body. Other
transfer codings, a coding list, duplicate `Transfer-Encoding` or
`Content-Length` headers and folded header lines are rejected. The request
head must arrive within 10 s, the body within `NYABASE_HTTP_BODY_DEADLINE_MS`,
and after that the exchange runs until it finishes, its own route is revoked
(the hostname leaves the snapshot or its binding, owner, container, instance,
address or target port changes; changes to other hostnames never interrupt
it, and a route that leaves and comes back is a new route), the snapshot
lease lapses, nothing moves for `NYABASE_HTTP_IDLE_TIMEOUT_MS` (waiting for the upstream's
first byte counts as idle), or the response has run for
`NYABASE_HTTP_RESPONSE_LIFETIME_MS` (default 30 min) since the end of the
request body. Long downloads, SSE and long-polling therefore work as long as
bytes flow at least that often and finish within that ceiling (EventSource
reconnects on its own). Upgraded tunnels (WebSocket) have no total lifetime,
only `NYABASE_HTTP_UPGRADED_IDLE_MS`. Each upstream container may hold at most
`NYABASE_HTTP_MAX_CONNECTIONS_PER_CONTAINER` connections at once across all its
hostnames, so one container cannot take the whole connection pool; one client
(IPv4 address / IPv6 `/64`) may hold at most
`NYABASE_HTTP_MAX_CONNECTIONS_PER_IP_PER_CONTAINER` of them, by default its
whole per-IP total, so a team behind one NAT using a WebSocket-heavy app
(code-server, Jupyter, Grafana) is limited by nothing tighter than the per-IP
cap (lower it to keep a few clients dripping request bodies or holding
WebSockets from locking a site's other visitors out); and all of one user's containers together may hold at most
`NYABASE_HTTP_MAX_CONNECTIONS_PER_OWNER`, so one tenant with many containers
cannot take the pool either. Unlike the listener limits, which close
silently, going over any of these is answered with a 503. A full container or
owner is logged as `HTTP proxy upstream connection limit reached; refusing
with 503` at warn level at most once a minute per container or owner
(`container_id`, `owner_id`, `binding_id`, `hostname`, `cap` =
`per_container` or `per_owner`, `limit`, and `refused` = 503s since the
previous line); one client over its per-container share is logged only at
debug level. Everything the proxy writes to the client itself (error
responses, `100 Continue`, the WebSocket 101, the closing shutdown and TLS
`close_notify`) must finish within a fixed 10 s, or the connection is reset.
When a response is cut short (idle timeout, response lifetime, route
revocation, upstream error) the proxy resets the client connection (TCP RST)
instead of closing it, so a close-delimited body cannot look complete.

**Control link liveness.** Each proxy must finish connecting to the
Backend (TCP, TLS and the WebSocket upgrade) within 10 s, pings the Backend
every 15 s, and drops the link when nothing at all (pong, ping, snapshot)
arrives for 45 s; it then starts its hold window and reconnects, so a Backend
that vanished without closing the socket is noticed in under a minute
rather than when TCP gives up. The Backend pings every admitted proxy every
15 s and terminates a link that sent nothing between two pings, so a proxy
host that disappeared frees its slot (the Backend admits at most 4 links per
proxy kind) within 30 s and cannot lock out its own reconnect.

**Backend restarts and agent outages.** After losing its control connection
the HTTP proxy keeps serving its last snapshot for `NYABASE_HTTP_CONTROL_HOLD_MS`,
but never past that snapshot's own lease (300 s), so the effective hold is
at most about five minutes. The Backend renews the snapshot every 100 s, so a
stopped or deleted container's route can linger up to that long (it answers
503); IP and hostname reuse is drained for 360 s, longer than any lease. A snapshot from a new control connection
replaces the held one at once. HTTP routes are gated on the platform's IP
claims, not on how recently an agent reported, so sites stay up while a
server's agent is disconnected; stopping or deleting the container, releasing
its address, or removing the binding still removes the route on the next
snapshot. A snapshot build that fails (over its size cap, or a database
error) likewise sends nothing: the HTTP proxies keep their last snapshot
until its 300 s lease runs out and then drop every route (404 on HTTP; on
HTTPS the certificates go too) until a build succeeds; the Backend retries on every change and every renewal and
logs each failure at error level with the time the proxies will fail closed.

Recreating only the Compose `backend` service
(`docker compose --env-file .env up -d backend`) does not drop
established `ssh -J` sessions; new Jump connections fail closed until the
Backend is ready again. If the Backend stays down longer than
`NYABASE_SSH_CONTROL_HOLD_MS`, or past the last snapshot's own lease
(whichever comes first), Jump fail-closes and established sessions are dropped. Replacing a proxy binary is
copy then restart: `install -m 0755` the new binary to `/usr/local/bin/`, then
`systemctl restart nyabase-ssh-proxy` (or `nyabase-http-proxy`). Restart alone
does not install the file, and restarting the SSH proxy drops every Jump
session.

Product instance NICs are Incus `nictype=bridged` on an operator-owned
unmanaged Linux bridge (`vmbr0`). SSH and HTTP proxies **may run on the
Incus host** and TCP to guest `:22` / HTTP. Host IPv4 may live on `vmbr0`
or on a separate management NIC; see the two layouts below. The snapshot
field remains `routedIp`. Do not use `incus network create`.

## Operator-owned LAN bridge (`vmbr0`)

Product NICs are bridged on an **operator-owned unmanaged Linux bridge**.
nyabase never creates the bridge, enslaves `bond0`, or moves the host IP.
Preflight fail-closes and prints the missing command. Delete leftover
`nyc-*` and `nyabase-preflight-*` instances **before** starting workers on
the bridged spec (`validateEth0` will not convert leftover macvlan NICs).

Do this on console/IPMI, not over the in-band SSH address being moved. One
declarative apply. `parentInterface` in nyabase is the bridge name (`vmbr0`).

**netplan** (typical Ubuntu; `bond0` already exists as a bond):

```yaml
network:
  version: 2
  renderer: networkd
  bonds:
    bond0:
      interfaces: [eno1, eno2]
      parameters:
        mode: 802.3ad
        lacp-rate: fast
        mii-monitor-interval: 100
      dhcp4: false
      accept-ra: no
  bridges:
    vmbr0:
      interfaces: [bond0]
      addresses: [<HOST_IPV4>/<PREFIX>]
      routes:
        - to: default
          via: <GATEWAY>
      nameservers:
        addresses: [<DNS>, ...]
      parameters:
        stp: false
        forward-delay: 0
      dhcp4: false
```

Apply atomically: `netplan try` then `netplan apply`.

**systemd-networkd:** `bond0.network` with `Bridge=vmbr0` and no `Address=`;
`vmbr0.netdev` `Kind=bridge`; `vmbr0.network` holds `Address=` / `Gateway=` /
`DNS=`. `networkctl reload` (or reboot). Do not `ip addr del` on `bond0` as a
separate SSH step.

**ifupdown** (Debian/PVE style): `bond0 inet manual` with `bridge-ports` on
`vmbr0 inet static`. `ifreload -a` (ifupdown2) or a reboot.
`ifdown bond0 && ifup vmbr0` as two steps **will** drop the session.

Single-NIC: enslave `eno1` the same way; it must have no IPv4 after apply.
VLAN: `bond0.100` → `vmbr100`; set nyabase `parentInterface=vmbr100`.
Product NICs never set `vlan` / `vlan.tagged` (mutually exclusive with IP
filtering).

After apply: `ip -d link show vmbr0` is a bridge, `bridge link` shows the
uplink slave, host IPv4 is on `vmbr0`, `bond0` has none, default route is
`dev vmbr0`. `nft list table bridge incus` may be empty until a filtered
instance starts.

**Do not put the host IPv4 on `vmbr0` until all of these are true:**

1. `bridge link` shows the uplink (`eth0` / `bond0`) as `master vmbr0`.
2. `/sys/class/net/vmbr0/carrier` is `1` (`LOWER_UP`, not `NO-CARRIER`).
3. The uplink has no global IPv4.

A `NO-CARRIER` bridge with the management address is a lockout: default
route is `linkdown`, SSH dies. `netplan apply` will still do this if
systemd-networkd fails to enslave the uplink (`Failed to set master
interface: Device or resource busy`) while it happily configures
`Address=` on `vmbr0`.

Do **not** `ip link add vmbr0` and then `netplan apply`: networkd logs
`Failed to create netdev: File exists` and skips enslaving. Do **not**
copy the uplink MAC onto `vmbr0` if netplan matches the NIC by
`macaddress:` — both interfaces then match and you get `Cannot find
unique matching interface`.

`EBUSY` on `ip link set <uplink> master vmbr0` is usually one of:

- A **macvlan/macvtap child still exists**, including in another netns
  (a leftover test `mv-sshproxy@eth0`). `ip link show type
  macvlan` in the host ns is not enough; check `ip netns exec <ns> ip
  link`. Delete leftovers before enslaving. A parent with macvlan
  children cannot join a Linux bridge.
- Some **virtio_net** NICs (observed on Debian 13 `6.12.*-cloud-amd64`
  inside a PVE VM): `br_add_if` rolls back at allmulticast even with no
  macvlan child (`entered allmulticast mode` then immediately `left`).
  Dummy devices enslave fine; macvlan on the same NIC still works. That
  NIC cannot be a guest-side `vmbr` uplink — use a NIC that can be a
  bridge port (`e1000`, a non-cloud virtio, or build `vmbr` on the
  hypervisor and pass a dedicated tap), not a nested bridge on this
  virtio.

**Dedicated container NIC** (host IP stays on the management interface):
enslave only the extra NIC (`e1000` / `eth1`) to `vmbr0` and put **no**
IPv4 on the bridge or the uplink. Host default route stays on `eth0`.
`parentInterface` is still `vmbr0`. Preflight accepts a host global IPv4
in a bound pool `cidr` on **any** host interface (typically `eth0`), not
only on the bridge. Do not move the management address onto `vmbr0` in
this layout.

```yaml
network:
  version: 2
  renderer: networkd
  ethernets:
    eth1:
      match:
        driver: e1000
      set-name: eth1
      dhcp4: false
      optional: true
  bridges:
    vmbr0:
      interfaces: [eth1]
      dhcp4: false
      optional: true
      parameters:
        stp: false
        forward-delay: 0
```

Debian **cloud** kernels often omit `e1000`. Use `linux-image-amd64` (generic)
if `modprobe e1000` says the module is missing.

If `ufw` / firewalld is active, allow in/route on `vmbr0`. nyabase does not configure host
firewall. If guest ping of the host IP fails, check ufw/firewalld **before**
rebuilding vmbr.

## Data ownership and failure behavior

- PostgreSQL is the sole source of truth. A PostgreSQL outage must stop new
  control mutations and reconciliation.
- Console sessions are held only in Backend memory and end with the process.
  Durable intents and reconciliation claims remain in PostgreSQL. Agents
  reconnect on their own after a Backend restart; agent enrollment tokens and
  credentials are stored (as digests) in PostgreSQL.
- Login rate limits are per Backend process and reset on restart. Failed
  sign-ins are counted per (client address, username) — 10 per 5 minutes —
  and per client address — 30 per 5 minutes, IPv6 bucketed per `/48`. There is
  no account-wide lockout, so nobody can lock a user out by guessing from
  another address (an IPv6 `/48` counts as one address). Wrong current-password entries by a signed-in user (password
  change, adding an SSH key) are limited to 10 per 5 minutes per user. Client
  addresses come from `server.trustedProxies` (see **TLS edge**).
- Volume destroy and purge wait while the executing server is offline (normal
  failure backoff and retry) instead of dropping the volume rows; only when the
  server or pool no longer exists is the destroy treated as having no executor.
  Deleting a server never drops a live shared volume: one placed only on that
  server stays tracked and is placed again when attached elsewhere.
- Deleting a server removes it from the control plane only and never touches
  its Incus. It is refused (`SERVER_NOT_EMPTY`) while the server still holds
  containers or local volumes, or while it is the last executor (online or
  not) of a CephFS shared backend that still has volumes
  (`details.strandedSharedVolumes`): delete those first, so the reconciler
  removes them from the host, and register another executor before removing
  the last one. `DELETE /api/servers/:id?force=true` skips the check and is
  only for a host that is gone for good or wiped; on a live host its instances
  would keep running while their addresses are handed out again. A forced
  delete of a backend's last executor keeps its live shared volumes listed
  (they cannot be attached or deleted until a new executor is registered) and
  only finishes destroys already in progress (`destroy_executor_gone`). To
  retire a CephFS backend, delete its volumes while an executor is still
  registered; volumes stranded by a forced delete can only be removed by
  registering an executor again.
- Agent streams (event stream, console, exec): the Backend waits up to 30 s
  for the agent's `incus.ws` reply and up to 35 s for the stream socket; a
  stream connecting later is closed with 1008. A stream that buffers more than
  16 MiB or 4096 frames before the Backend reads it is closed with 1009 and
  shows up as an event-stream reconnect or a failed exec.
- `POST /api/agent/enroll` allows 30 attempts per 10 minutes per client (one
  IPv4 address or one IPv6 `/48`, from `server.trustedProxies`); past 4096
  tracked clients the least recently seen are forgotten instead of refusing
  everyone.
- Browser sessions: each refresh extends a session by
  `auth.refreshTokenExpiresDays` (idle timeout) but never past login +
  `auth.sessionMaxLifetimeDays` (default 30); both are admin-only online
  settings, and a lower cap applies to existing sessions on their next refresh.
  Presenting an already-rotated refresh token revokes that session (audit
  `user.refresh_token_reuse`, warn log `Refresh token reuse: revoked session …`),
  except a lost-response retry with the same request id or a concurrent refresh
  with the immediately previous token within 15 s (401 `REFRESH_SUPERSEDED`,
  cookie kept; the browser retries once). A session remembers its newest 256
  retired tokens and may not forget one retired less than
  min(`auth.jwtExpiresIn`, 60 min) + 2 minutes ago, so it rotates at most 256
  times per that window (beyond that 429 `AUTH_RATE_LIMITED` with
  `Retry-After`, cookie kept; the browser waits and retries up to 3 times, then
  shows a transient error without signing out automatically; a cold load shows
  a wait-and-retry screen that also offers 退出登录). The window is capped at
  62 minutes so that a long lifetime (e.g. 24h, where every page load or new
  tab rotates) never throttles a session for hours. With a lifetime of up to
  60 minutes a token retired within one lifetime (+2 min) is therefore always
  recognised as reuse while the victim has a tab making requests; with a longer
  lifetime that is best effort beyond the window; older ones are merely
  invalid.
- Incus instances and custom volumes that carry this installation's labels but
  have no row (an instance `user.nyabase.server_id` of this server; a volume
  `user.nyabase.scope` of this server or of the pool's shared backend) are
  orphans. A full scan records each in `control.orphan_sightings`, force-stops
  an orphan instance at once, and deletes an orphan only after it has been seen
  for 7 days. Unlabelled `nyv-*` volumes (another installation on the same host,
  or created by hand) are never deleted.
- A server marked `unreachable` while its agent stays connected recovers on
  its own: the Backend probes Incus through the agent with backoff (15 s,
  doubling up to 5 min), restores `online` on success and wakes a full scan.
- Metrics samples queue in Backend memory (bounded by point and byte limits)
  and are written directly to VictoriaMetrics. When VictoriaMetrics is down or
  the queue is full, the oldest batches are dropped and counted in the
  `droppedBatches` telemetry field; there is no on-disk buffer.
- VictoriaMetrics data lives in `vm-data`. Its outage must not block control-plane
  writes or Incus reconciliation.

After a Backend restart, validate that durable intents converge through the
worker's periodic full scan. During a VictoriaMetrics outage, PostgreSQL control
mutations and Incus reconciliation must remain responsive; metric ingestion is
bounded and lossy until VictoriaMetrics returns.

Do not place PostgreSQL and VictoriaMetrics data in the same host filesystem
quota. PostgreSQL needs low-latency durable storage; VictoriaMetrics needs
sustained sequential I/O.

## Capacity

Start with a representative seven-day measurement rather than treating the
example limits as universal:

```text
samples_per_second =
  servers * average_active_series_per_server / collection_interval_seconds
```

Keep at least 20% of the VictoriaMetrics filesystem free. Prefer vertical scaling of VictoriaMetrics Single; move to a
cluster only when a single instance cannot meet measured capacity or the
metrics availability SLO requires instance-level failover.

Budget PostgreSQL connections per Backend process. Every process uses its
configured `database.poolMax` business pool. Keep the sum of those pools plus
migration and operations headroom below PostgreSQL `max_connections`.

Compose sets CPU, memory and PID ceilings for every service. Treat the example
values as safety bounds, not reservations or sizing claims. Override them from
the measured workload and verify the rendered result before rollout. Each
`*_CPUS` value must not exceed the host's CPU count (`nproc`): Docker refuses
to create a container with a larger CPU limit, so `up` fails. The defaults
(2.0 each) start on any host with two CPUs; on a one-CPU host set all three to
`1.0`, and on a larger host raise PostgreSQL and the Backend first (the three
ceilings may add up to more than the host has; they bound each service, they
do not partition the CPUs):

```bash
docker compose --env-file .env config --format json > rendered-compose.json
node scripts/http-load-gate.mjs \
  http://127.0.0.1:3001/api/health/ready 1000 32
```

The load gate requires every bounded request to return the expected status and
prints p50/p95/p99/max latency. `HTTP_LOAD_REQUEST_TIMEOUT_MS` is a hard
per-request ceiling; a release latency threshold must still come from the
product SLO and stored baseline.

## Database roles

The Backend connects as `nyabase`, a role that owns the `nyabase` database and
nothing else: it is not a superuser and has no `CREATEDB`, `CREATEROLE`,
`REPLICATION` or `BYPASSRLS`. Owning the database lets it create its schemas
and run its migrations at boot; it cannot read files or run programs on the
PostgreSQL host (`COPY … TO PROGRAM`), touch other databases or create roles.
The cluster superuser `postgres` (password `POSTGRES_PASSWORD`) is for
operators only and is used from inside the `postgres` container (local
connections there are trusted, so no password is needed). A production Backend
connected as a superuser logs `Connected to PostgreSQL as a superuser` at
boot.

The role and its database are not created by a PostgreSQL init hook, which
runs only on the first start of an empty data volume and is skipped for good
once that start failed. The one-shot Compose service `postgres-app-role` runs
`deploy/postgres-app-role.sh` on every `docker compose up` that starts the
Backend, which waits for it to succeed: it creates the role with
`NYABASE_DB_PASSWORD` and the database it owns when either is missing, and
fails when the role has more than `LOGIN` (a superuser, say) or the database
belongs to someone else. It never changes an existing role, password
included (see **Rotating secrets**). It connects over the `postgres`
container's trusted loopback, and runs as root holding only
`CAP_DAC_READ_SEARCH`, so it reads the script whatever mode the checkout gave
it. When it fails, `docker compose up` reports `service "postgres-app-role"
didn't complete successfully` and leaves the Backend stopped; read why with
`docker compose --env-file .env logs postgres-app-role`, fix it, and run it
again on its own with
`docker compose --env-file .env run --rm postgres-app-role` (or just `up` the
Backend again).

Owning its tables, the Backend role can still alter them: audit events are
append-only for the application (an update is rejected by a trigger, rows are
deleted only by the retention purge), not against someone who runs arbitrary
SQL as that role, who can drop the trigger or delete events.

**Moving an existing installation off the superuser.** Installations created
before this layout run the Backend as the superuser `nyabase` that the image
created at initdb. Converting one takes a short outage: the Backend stops, the
superuser is renamed to `postgres`, and the data is restored into a new
database owned by a new, ordinary `nyabase` role (the restore makes it the
owner of every object). The old database stays as the rollback point.

1. In `deploy/.env`: remove `POSTGRES_DB` and `POSTGRES_USER`, add
   `NYABASE_DB_PASSWORD` (`openssl rand -hex 32`) and put it into
   `DATABASE_URL` in place of the old password. `POSTGRES_PASSWORD` stays: it
   remains the superuser's password. Set `NYABASE_VERSION` to the release
   being installed (the checkout with this layout, for example
   `git describe --tags --always`): every `docker compose` command below
   refuses to run without it. Build that release's image now, while the old
   Backend keeps serving: `docker compose --env-file .env build backend`.
   Step 5 starts it.
2. Stop the Backend (`docker compose --env-file .env stop backend`), then take
   and verify a logical backup with the current `pg_ops` setup (see **Logical
   backups**).
3. Recreate the `postgres` container with the new environment (the data
   volume is kept), then rename the superuser through a temporary one (a role
   cannot rename itself) and set the old database aside:

   ```bash
   docker compose --env-file .env up -d postgres
   pg_exec() {
     docker compose --env-file .env exec -T postgres \
       psql --no-psqlrc -v ON_ERROR_STOP=1 -d postgres "$@"
   }
   pg_exec -U nyabase -c 'CREATE ROLE nyabase_rename SUPERUSER LOGIN'
   pg_exec -U nyabase_rename -c 'ALTER ROLE nyabase RENAME TO postgres'
   pg_exec -U postgres -c 'DROP ROLE nyabase_rename' \
     -c 'ALTER DATABASE nyabase RENAME TO nyabase_superuser_owned'
   ```

4. Create the Backend role and its empty database with the same one-shot
   service that `docker compose up` runs before the Backend:
   `docker compose --env-file .env run --rm postgres-app-role`.
5. Rewrite `$ops_dir/pgpass` with `NYABASE_DB_PASSWORD` (the one-time setup
   under **Backup and restore contract**), restore the backup into the new
   database and start the Backend:

   ```bash
   NYABASE_PG_TARGET_URL=postgresql://nyabase@postgres:5432/nyabase \
     pg_ops restore-logical --input "/backups/$backup_name" --confirm-database nyabase
   docker compose --env-file .env up -d backend
   ```

6. Once readiness and the panel check out (and no superuser warning is
   logged), drop the old database:
   `pg_exec -U postgres -c 'DROP DATABASE nyabase_superuser_owned'`. To roll
   back before that, stop the Backend, swap the two database names back,
   point `DATABASE_URL` at the superuser `postgres` with `POSTGRES_PASSWORD`
   and start it with `docker compose --env-file .env up -d --no-deps backend`
   (`postgres-app-role` refuses a `nyabase` database its role does not own).

## Backup and restore contract

Compose volumes are not backups. Store backups in a different failure domain.
The repository ships `deploy/postgres-ops.sh` as the fail-closed local
primitive for logical backups, physical base backups, verification, restores,
and upgrade preflight. It reads connection strings from named environment
variables so they are not copied into shell history; keep passwords out of the
URL too and give libpq a mode-0600 `PGPASSFILE`.

The script needs PostgreSQL 18 client tools and a network path to the server.
In the shipped Compose file PostgreSQL has no published port and sits only on
the internal `control-plane` network, so do not run the script on the host.
Run it in a throwaway container from the same `postgres` image, attached to
that network, with the script, the password file and a backup directory
mounted. Compose names the network `<project>_control-plane`; the file sets
`name: nyabase`, so it is `nyabase_control-plane` unless you override the
project name (`docker network ls --filter label=com.docker.compose.network=control-plane`).

The local staging directory `/srv/nyabase-backups` has one owner: the
operator account that runs `pg_ops` by hand (root, if only root does). Every
archive in it is written and read as that owner: `pg_ops` runs its container
as you and refuses a staging directory you do not own, and the scheduled
backup (**Scheduled backups**) runs its dump as the directory's owner. So the
archives the timer takes can be verified and restored by hand, and a
pre-upgrade backup can be taken without root. Other operators use that
account (`sudo -iu <owner>`); `postgres-ops.sh` reports a uid that may not
read an archive or write the directory as such, not as a checksum failure.

One-time setup, from `deploy/` on the Compose host, as that operator (who can
run `docker`):

```bash
umask 077
ops_dir="$HOME/nyabase-ops"            # holds only the password file
backup_root=/srv/nyabase-backups       # local staging; copy off-host afterwards
mkdir -p "$ops_dir"
chmod 0700 "$ops_dir"
# Owned by you, mode 0700 (skip if it exists and `ls -ld` shows you as owner).
sudo install -d -m 0700 -o "$(id -un)" -g "$(id -gn)" "$backup_root"
# Re-owning an existing directory leaves the archives in it as they were:
# installs that followed an earlier Scheduled backups step have root-owned
# 0600 archives there. Hand those to you as well, or pg_ops cannot verify or
# restore them.
sudo find "$backup_root" -maxdepth 1 -type f -name 'nyabase-*' \
  -exec chown "$(id -un):$(id -gn)" {} +

# libpq password file: host:port:database:user:password. The password is read
# from the terminal, so it is neither in shell history nor on a command line.
IFS= read -rsp 'Backend database password (NYABASE_DB_PASSWORD): ' pg_password; echo
pg_password="${pg_password//\\/\\\\}"
pg_password="${pg_password//:/\\:}"
printf 'postgres:5432:*:%s:%s\n' nyabase "$pg_password" >"$ops_dir/pgpass"
unset pg_password
chmod 0600 "$ops_dir/pgpass"
```

Logical backups and restores run as the Backend role `nyabase`, which owns
everything they read and write; the superuser is never used over the network.
Then define a helper in the shell that runs the operations (repeat this in
every new shell, from `deploy/`):

```bash
ops_dir="$HOME/nyabase-ops"
backup_root=/srv/nyabase-backups
pg_network=nyabase_control-plane
pg_image="$(docker compose --env-file .env config --images | grep '^postgres:' | sort -u)"

pg_ops() {
  [[ -O "$backup_root" ]] || {
    echo "pg_ops: $backup_root belongs to $(stat -c %U "$backup_root"), not $(id -un); run pg_ops as its owner" >&2
    return 1
  }
  docker run --rm \
    --network "${PG_OPS_NETWORK:-$pg_network}" \
    --user "$(id -u):$(id -g)" \
    --volume "$PWD/postgres-ops.sh:/opt/nyabase/postgres-ops.sh:ro" \
    --volume "$ops_dir/pgpass:/run/nyabase/pgpass:ro" \
    --volume "$backup_root:/backups" \
    --env PGPASSFILE=/run/nyabase/pgpass \
    --env NYABASE_PG_SOURCE_URL="${NYABASE_PG_SOURCE_URL:-postgresql://nyabase@postgres:5432/nyabase}" \
    --env NYABASE_PG_TARGET_URL="${NYABASE_PG_TARGET_URL:-}" \
    "$pg_image" \
    bash /opt/nyabase/postgres-ops.sh "$@"
}
```

The container runs as your uid, the staging directory's owner, so the
archives in `$backup_root` belong to you (mode 0600) and the password file
stays readable only by you. Paths given to `pg_ops` are container paths under
`/backups`.

### Logical backups

Before every release and at the chosen logical-backup interval:

```bash
backup_name="nyabase-$(date -u +%Y%m%dT%H%M%SZ).dump"
pg_ops logical-backup --output "/backups/$backup_name"
pg_ops verify-logical --input "/backups/$backup_name"
```

The command refuses to overwrite an existing target, creates a SHA-256
sidecar, and validates the custom archive with `pg_restore --list`. Transfer
both files (`$backup_root/$backup_name` and `$backup_root/$backup_name.sha256`)
to immutable/off-host storage only after this succeeds. Never store
`config.yaml` or `.env` with them (see **Secrets are not in the backup**).

### Secrets are not in the backup

A dump holds the TLS private key of every HTTP domain pool, the SSH proxy host
key and every user's container host CA key, encrypted with a key derived from
`ssh.keyEncryptionSecret`, and every user id, role and `auth_version` an access
token carries. Anyone holding a dump and `config.yaml` can therefore decrypt
those keys and, with `auth.jwtSecret`, sign an access token for any
administrator. Backups and secrets must not be readable by the same people or
credentials:

- Keep `deploy/config.yaml` and `deploy/.env` (the four boot secrets and both
  database passwords) in a secret store of their own (a password manager or
  vault entry, or an offline encrypted copy) that only the administrators of
  the Compose host can read. Not in `NYABASE_BACKUP_ROOT`, not in the off-host
  backup destination, and not reachable with the upload command's
  credentials; exclude `deploy/` from any host-level file backup that lands
  there.
- `ssh.keyEncryptionSecret` never changes, so the one stored copy pairs with
  every database backup. Update the stored copy whenever another secret is
  rotated (see **Rotating secrets**).
- Restoring onto a new host needs only `ssh.keyEncryptionSecret` from the
  store; the other secrets and the database passwords may be new.
- The dumps still contain personal data and password hashes. Keep the backup
  destination access-restricted and encrypted at rest (storage-side
  encryption, or encrypt in the upload command, for example with `age` to a
  recipient whose identity lives in the secret store); `postgres-ops.sh`
  does not encrypt.

### Scheduled backups

`deploy/nyabase-backup.sh`, run daily by `nyabase-backup.timer`, takes and
verifies the logical backup above without an operator. Install it on the
Compose host from the checkout, as root:

```bash
install -m 0755 deploy/nyabase-backup.sh /usr/local/sbin/nyabase-backup
install -m 0644 deploy/nyabase-backup.service deploy/nyabase-backup.timer \
  /etc/systemd/system/
install -d -m 0755 /etc/nyabase
install -m 0600 deploy/backup.env.example /etc/nyabase/backup.env
# Owned by the operator who runs pg_ops by hand (see Backup and restore
# contract); skip if that setup already created it.
install -d -m 0700 -o <operator> -g <operator-group> /srv/nyabase-backups
# Archives an earlier version of this step left there are root-owned 0600;
# re-own them with the directory (`chown <operator>: .../nyabase-*`).
find /srv/nyabase-backups -maxdepth 1 -type f -name 'nyabase-*' \
  -exec chown <operator>:<operator-group> {} +
# edit /etc/nyabase/backup.env: NYABASE_DEPLOY_DIR, the upload command
systemctl daemon-reload
systemctl enable --now nyabase-backup.timer
systemctl start nyabase-backup.service    # a first run now
journalctl -u nyabase-backup.service -n 20 --no-pager
```

Re-run the first `install` after each upgrade of the checkout; the service
takes `postgres-ops.sh` from `NYABASE_DEPLOY_DIR` itself, so the staging
directory's owner must be able to read it. A run finds the running `postgres`
container by its Compose labels, dumps and verifies as the staging
directory's owner in a throwaway container from the same image joined to that
container's network namespace (the trusted loopback, so there is no password
file), hands the archive and its `.sha256` to `NYABASE_BACKUP_UPLOAD_COMMAND`, and then deletes
local archives older than `NYABASE_BACKUP_KEEP_DAYS` (14). A failed dump,
verification or upload fails the unit and deletes nothing. The timer fires
daily at 03:15 plus up to 30 minutes and catches up at boot after a missed
run; change it with `systemctl edit nyabase-backup.timer`. The unit sees
`/home` read-only, so keep `NYABASE_BACKUP_ROOT` elsewhere.

`/srv/nyabase-backups` is staging on the database's own host. A backup exists
only once the upload command has copied it to another failure domain (object
storage with versioning or object lock, or another host) that keeps its own
retention and is readable by fewer people than the host. Alert when
`nyabase-backup.service` fails (`systemctl is-failed`, or an `OnFailure=`
drop-in that calls your alerting) and when the newest off-host archive is
older than about 26 hours. Without the timer, run the commands under
**Logical backups** from cron instead; the requirements are the same.

### Restore drills

Restore drills always use a new, explicitly named database. Never point a
drill at production. Create the empty target over the local socket inside the
`postgres` container (no password needed there), restore, inspect, drop:

```bash
docker compose --env-file .env exec -T postgres \
  psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c 'CREATE DATABASE nyabase_restore_drill OWNER nyabase TEMPLATE template0'
NYABASE_PG_TARGET_URL=postgresql://nyabase@postgres:5432/nyabase_restore_drill \
  pg_ops restore-logical \
    --input "/backups/$backup_name" \
    --confirm-database nyabase_restore_drill
docker compose --env-file .env exec -T postgres \
  psql -U nyabase -d nyabase_restore_drill \
  -c 'SELECT version, name, applied_at FROM system.schema_migrations'
docker compose --env-file .env exec -T postgres \
  psql -U postgres -d postgres -c 'DROP DATABASE nyabase_restore_drill'
```

The restore refuses PostgreSQL maintenance databases, checks the exact
database name, and refuses every non-empty target without modifying it. There
is no in-script replace mode. Objects are restored without their original
owners and grants, so they belong to the restoring role (`nyabase`), which is
the role the Backend connects as; create every target database `OWNER nyabase`
(the role cannot create databases itself). The logical archive and this helper do not
preserve database-level ACL, comments, or `ALTER DATABASE` settings; the
shipped Compose database has none.

### Restoring production

A restored database rewinds the control plane, not the hosts: every Incus host
keeps running what it ran a moment ago. Putting a backup back into service
(disaster recovery, or rolling back an upgrade) therefore has to handle:

- **Newer containers.** Containers created after the backup keep running with
  addresses that the restored database considers free and hands out again;
  IP pools are shared across servers, so the duplicate can appear on any
  server of the LAN.
- **Servers added after the backup.** The restored database has no row for
  them: their agents are refused, so nothing on those hosts is ever scanned
  or stopped.
- **Servers re-enrolled after the backup.** The restored row holds the
  previous credential digest, so those agents are refused as well.
- **The reconciler does not wait.** As soon as an agent reconnects it runs the
  pending intents and starts the containers the restored database wants
  running, before a full scan has stopped the newer instances.
- **Identity rewinds too.** Users, roles, passwords, grants, SSH keys and
  sessions are as they were at the backup, including sessions revoked since.

The Backend has no maintenance mode, so the TLS edge keeps everyone but the
host agents and the operator out, and every newer instance is stopped before
the restored Backend starts. Tenants are down from step 3 until step 5 starts
their containers again; that is the price of never running two containers on
one address.

1. **Close the edge.** Serve the panel's host from a maintenance server block
   that forwards only the host agents (`/ws/agent`, `/ws/agent/stream`, and
   `/api/agent/enroll` for re-enrollment) and the operator's own address, and
   refuses everything else, including `/ws/ssh-proxy`, `/ws/http-proxy` and
   `/ws/console` (certificate lines as in **TLS edge**):

   ```nginx
   server {
       listen 443 ssl;
       server_name nyabase.example.com;
       ssl_certificate     /etc/nginx/tls/nyabase.crt;
       ssl_certificate_key /etc/nginx/tls/nyabase.key;

       location ~ ^/ws/agent(/stream)?$ {
           proxy_pass http://127.0.0.1:3001;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $remote_addr;
           proxy_set_header Upgrade $http_upgrade;
           proxy_set_header Connection $connection_upgrade;
           proxy_buffering off;
           proxy_read_timeout 1h;
           proxy_send_timeout 1h;
       }
       location = /api/agent/enroll {
           proxy_pass http://127.0.0.1:3001;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $remote_addr;
       }
       # The operator doing the restore: sign-in, enrollment tokens, checks.
       location / {
           allow 198.51.100.7;
           deny all;
           proxy_pass http://127.0.0.1:3001;
           proxy_http_version 1.1;
           proxy_set_header Host $host;
           proxy_set_header X-Forwarded-For $remote_addr;
           proxy_set_header X-Forwarded-Proto https;
       }
   }
   ```

   The proxies lose their control links: the HTTP proxy stops routing within
   about five minutes and the SSH proxy refuses new Jump connections.
2. **Stop the Backend** (`docker compose --env-file .env stop backend`), before
   touching the hosts: a running Backend would start their containers again.
3. **Stop every Nyabase instance on every host** that has run `nyabase-agent`
   since the backup was taken. Take the hosts from your inventory, not from
   the restored database, which lacks servers added later. On each host, with
   the agent left running:

   ```bash
   incus list --format csv --columns n | grep '^nyc-' | xargs -r incus stop --force
   ```

   A host you cannot reach must not come back on the LAN until this is done
   on it.
4. **Restore the database** into a new one and swap the names, then, still
   with the Backend stopped, end every session (sessions revoked after the
   backup are valid again in the restored rows) and list the servers the
   restored database knows:

   ```bash
   docker compose --env-file .env exec -T postgres \
     psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
     -c 'CREATE DATABASE nyabase_restored OWNER nyabase TEMPLATE template0'
   NYABASE_PG_TARGET_URL=postgresql://nyabase@postgres:5432/nyabase_restored \
     pg_ops restore-logical \
       --input "/backups/$backup_name" \
       --confirm-database nyabase_restored
   docker compose --env-file .env exec -T postgres \
     psql -U postgres -d postgres -v ON_ERROR_STOP=1 \
     -c 'ALTER DATABASE nyabase RENAME TO nyabase_replaced' \
     -c 'ALTER DATABASE nyabase_restored RENAME TO nyabase'
   docker compose --env-file .env exec -T postgres \
     psql -U postgres -d nyabase -v ON_ERROR_STOP=1 \
     -c 'DELETE FROM iam.refresh_tokens' \
     -c 'SELECT id, name, agent_hostname FROM infra.servers ORDER BY name'
   ```

5. **Start the restored Backend.** Set `NYABASE_VERSION` to the release the
   backup was taken with (its image is still on the host; otherwise check that
   release out and build it), then
   `docker compose --env-file .env up -d backend`. Agents of the servers it
   knows reconnect; the reconciler starts the containers the restored
   database wants running, with its addresses, and every full scan (at each
   agent connect, then every minute) records the instances it does not know
   in `control.orphan_sightings` and keeps them stopped.
6. **Fix the servers that are refused.** Their agents log `Backend rejected
   the agent credential` and the servers do not come `online`. The Backend
   lists every refused agent at the top of the servers page (服务器; `GET
   /api/admin/agent-rejections`, admin), with the server id its credential
   claims, the client address it dialed from, the reason and how often it
   tried, and logs a warning once per server id. One client address (IPv4
   address / IPv6 `/48`) holds at most 16 entries, since anyone can present a
   credential naming any id; past that, refused agents behind the same NAT
   appear as the listed ones are fixed. The list is kept in memory:
   it shows the agents that dialed in since the Backend started (a refused
   agent retries about once a minute) and drops one that authenticates or
   stays silent for an hour.
   - 凭据与本库不符 (`bad_secret`): the server is in the list from step 4 and
     was enrolled or re-enrolled after the backup: sign in, issue a new
     enrollment token for it, and re-enroll its agent with that token
     (**接入（enrollment）**, step 3).
   - 本库没有此服务器 (`unknown_server`): the host was added after the backup
     (compare the client address with your inventory). Stop its agent
     (`systemctl disable --now nyabase-agent`). Its instances and `nyv-*`
     volumes are labelled with a server id the restored database does not
     know, so no scan will ever stop or delete them: export what the tenants
     need (see **After a restore**) and delete the rest by hand
     (`incus delete`, `incus storage volume delete`). Only then register the
     host again as a new server, if it should stay.
7. **Check before reopening.** Every server in the restored database is
   `online` (`SELECT name, status FROM infra.servers`), no refused agent on
   the servers page was seen after you fixed it (an entry stays for an hour
   after its agent stops), and a few minutes have passed since the last one
   connected. Re-apply, from your own records (the audit trail rewound as
   well), what the backup undid and still matters:
   users disabled or demoted, grants revoked and passwords reset after the
   backup are back in force, and containers deleted after the backup are
   recreated, empty, from their images; delete those again.
8. **Reopen the edge** with the normal server block. The proxies reconnect and
   route from the restored database.

Start the Backend release whose migrations match the backup (see **Upgrading
the Backend**); a newer one migrates the restored database forward on boot, an
older one refuses to start. Once readiness and the panel check out, drop
`nyabase_replaced`.

### Physical base backups and PITR

The shipped Compose PostgreSQL keeps the image's default `pg_hba.conf`:
replication connections are accepted only from inside the container
(`127.0.0.1`/`::1`, `trust`), not over the `control-plane` network. Run the
base backup in the `postgres` container's network namespace so it connects
over loopback (no password is used there) as the superuser `postgres`, which
has `REPLICATION` (the Backend role does not):

```bash
base_name="base-$(date -u +%Y%m%dT%H%M%SZ)"
PG_OPS_NETWORK="container:$(docker compose --env-file .env ps -q postgres)" \
NYABASE_PG_SOURCE_URL=postgresql://postgres@127.0.0.1:5432/postgres \
  pg_ops base-backup --output-dir "/backups/$base_name"
pg_ops verify-base --input-dir "/backups/$base_name"
```

To take base backups over the network instead (from another host or a
dedicated least-privilege role with `REPLICATION`), add a
`host replication <role> <network> scram-sha-256` line to `pg_hba.conf` in the
`postgres-data` volume and reload PostgreSQL; the default Compose setup does
not do this.

`base-backup` streams WAL and runs `pg_verifybackup` before success, so the
result is a consistent standalone copy of the cluster. Point-in-time recovery
additionally needs every WAL segment archived continuously to a separate
failure domain, and the shipped Compose PostgreSQL does **not** archive WAL
(`archive_mode` is off): PITR is not available until you configure
`archive_mode` and an `archive_command`/`archive_library` for your storage.
It is off by default because an archive that fails (full disk, unreachable
storage) makes PostgreSQL keep every WAL segment in `postgres-data` until the
volume fills and the database stops. A minimal setup archives to a host
directory owned by uid 999 (the image's `postgres` user, mode 0700) through a
`docker-compose.override.yml` next to `docker-compose.yml`, then restarts
PostgreSQL:

```yaml
services:
  postgres:
    command:
      - postgres
      - -c
      - archive_mode=on
      - -c
      - archive_timeout=300
      - -c
      - >-
        archive_command=test ! -f /wal-archive/%f
        && cp %p /wal-archive/%f.partial && sync /wal-archive/%f.partial
        && mv /wal-archive/%f.partial /wal-archive/%f && sync /wal-archive
    volumes:
      - /srv/nyabase-wal:/wal-archive
```

That directory is still the database's host: copy it off continuously, alert on
its free space, and remove segments older than the oldest base backup you keep
(`pg_archivecleanup`).
Then alert on archive failure and on WAL archive age exceeding the declared
RPO, and retain at least one verified base backup older than the RPO window.
Storage-specific archive transport and retention belong to the deployment
platform; do not pretend a local Compose volume provides either.

After configuring archiving, prove the chain instead of checking configuration
text alone:

```bash
PG_OPS_NETWORK="container:$(docker compose --env-file .env ps -q postgres)" \
NYABASE_PG_SOURCE_URL=postgresql://postgres@127.0.0.1:5432/postgres \
  pg_ops pitr-archive-probe \
    --output "/backups/pitr-probe-$(date -u +%Y%m%dT%H%M%SZ).txt" \
    --timeout-seconds 60
```

It runs as the superuser over loopback because forcing a WAL switch needs it.

The probe requires archiving to be enabled, records the current archiver
failure boundary, forces one WAL switch, and waits until `last_archived_wal`
reaches that segment on the same timeline. Ordering uses the configured WAL
segment size, including the 16 MiB log/segment wrap; a timeline change or any
new archiver failure fails closed. The proof records the target/observed WAL,
historical/final failure counts and last failed segment without the archive
command or credentials. Run it from a monitored schedule at an interval
shorter than the declared RPO.

For physical PITR, provision a new empty cluster using the same PostgreSQL
major, verify the base backup, copy it into that stopped cluster's `PGDATA`
(owned by the server's uid, `999` in the `postgres` image, mode 0700),
configure `restore_command` for the off-host WAL archive and set the required
`recovery_target_time`, then start it isolated from application traffic.
Promote only after schema compatibility, row-count/application invariants, and
the desired recovery timestamp are verified, and put it into service with the
steps of **Restoring production** (closed edge, stopped instances, refused
servers) around the switch.

### After a restore

On the servers the restored database knows, every container and volume
created after the backup is an orphan: full scans keep its instance stopped
and delete it, with its volumes, 7 days after it was first seen.
`control.orphan_sightings` lists them with `first_seen_at`. Within those 7
days, copy out what tenants need (`incus export nyc-<id> <file>` on the host,
or `incus storage volume export`) and hand it to them; do not start an orphan
on the bridged network, its address may belong to another container by now.
There is no way to adopt an orphan back into the database.

Record drill evidence instead of claiming an unmeasured RPO/RTO:

```text
backup_started_at_utc=
last_archived_wal_at_utc=
restore_started_at_utc=
readiness_verified_at_utc=
measured_rpo_seconds=
measured_rto_seconds=
backup_artifact_sha256=
operator=
```

### VictoriaMetrics

VictoriaMetrics backup must use `vmbackup` against an instant snapshot and copy
it to object storage or another host. `vmrestore` is an offline operation:
stop VictoriaMetrics, restore into its data path, then start it. Its API is
not published on the host: run `vmbackup` as a container attached to the
`nyabase_telemetry` network (`-snapshot.createURL=http://victoriametrics:8428/snapshot/create`)
with the `vm-data` volume mounted, plus whatever network reaches the backup
destination.

### Lost `ssh.keyEncryptionSecret`

Take `ssh.keyEncryptionSecret` from the secret store (**Secrets are not in
the backup**). If the secret is gone (or a restore paired the database with a
new one), nothing else breaks, but the encrypted keys are unrecoverable:

- **SSH proxy**: rotate the proxy host key from the admin SSH proxy page
  (rotation does not need the old key). Users see a new host key fingerprint.
- **Container host certificates**: the reconciler logs that a user's host CA
  cannot be decrypted and stops issuing certificates (existing ones keep
  working). Use **重置容器证书 CA** on the admin SSH proxy page: every user gets a
  new CA and every active container is queued for a new certificate. Users must
  copy the new `@cert-authority` line from their profile.
- **HTTP proxy**: snapshots skip every domain pool whose key no longer
  decrypts and log `TLS key cannot be decrypted`; its sites keep serving plain
  HTTP and fail HTTPS until the certificate and key are uploaded again.

## Upgrades

### Upgrading the Backend

The schema lives in `packages/backend/src/platform/persistence-pg/migrations/`.
With `DB_MIGRATIONS_RUN=true` (the Compose default) every Backend boot takes a
PostgreSQL advisory lock, applies the pending migrations in order (each in its
own transaction), and only then serves traffic; with `false` it refuses to
boot while any migration is pending. Every boot also checks that the applied
migrations are exactly a prefix of the ones it ships, with matching checksums.
After launch, migrations are append-only: a released migration is never
edited, and a CI test pins each released file's checksum.

1. Take and verify a logical backup (see **Logical backups**) immediately
   before the upgrade, and keep it with the release record.
2. Check out the new release, set `NYABASE_VERSION` in `.env` to it, then
   build its image and restart only the Backend:
   `docker compose --env-file .env build backend` and
   `docker compose --env-file .env up -d backend`. Never build two releases
   under one tag: the build replaces the image a rollback would start.
3. Watch `docker compose --env-file .env logs -f backend` for
   `Applied N PostgreSQL migration(s)` and confirm
   `curl --fail http://127.0.0.1:3001/api/health/ready`.

There is no down-migration. A Backend from before a migration does not start
on a database that has it applied (`Applied migration … is missing from the
application`), so rolling back across a new migration means restoring the
pre-upgrade backup (see **Restoring production**) and starting the previous
release on it, following every step there. Changes made between the upgrade
and the restore are lost, and containers or volumes created in that window
become orphans (see **After a restore**). A rollback within the same migration set
is setting `NYABASE_VERSION` back to the previous release and
`docker compose --env-file .env up -d backend`: its image is still on the
host, nothing is rebuilt.

Keep the images of the last few releases (`docker image ls nyabase-backend`)
and remove older ones by tag (`docker image rm nyabase-backend:<tag>`). Do not
run `docker image prune -a` on this host: it deletes every image no container
uses, including the previous release.

The migrations up to `000007_user-admin-role` were squashed into
`000001_initial.sql` on 2026-10-26; the new file yields exactly the schema the
seven produced (compared with `pg_dump --schema-only`). A database that applied
the seven (production did) is moved over by hand, once, with the Backend
stopped: after a logical backup, in one transaction
`DELETE FROM system.schema_migrations WHERE version <> '000001'` and
`UPDATE system.schema_migrations SET checksum = '<sha256 of 000001_initial.sql>'
WHERE version = '000001'`, then start the new release. A database on an older
release than `000007` is not moved this way: upgrade it to a release that
still ships `000007` first. That migration removed the `operator` role (every
operator became a plain `user`).

A database created by a pre-launch build is not upgradable to the launch
build: before launch the single baseline migration was edited in place, so its
checksum no longer matches (`Applied migration 000001_initial no longer
matches its SQL file`). Recreate it: stop the stack, remove the
`postgres-data` volume (`docker compose --env-file .env down` then
`docker volume rm nyabase_postgres-data`), start again, and re-enroll the
servers. Incus instances and volumes created by the old database are orphans
to the new one; clean them up on the hosts.

#### Before applying 000012 (singleton volumes)

`000012_singleton-volumes` refuses to run (the Backend does not start, the
database is left as it was) while any data-disk or shared-backend grant is
unlimited, or while a user holds several live volumes on one pool or shared
backend. Before the upgrade, with the old release still running:

1. List them (read-only) and give every unlimited grant a size in the panel:
   `SELECT user_id, pool_id FROM iam.storage_pool_grants WHERE limit_bytes IS NULL;`
   `SELECT user_id, shared_backend_id FROM iam.shared_backend_grants WHERE limit_bytes IS NULL;`
2. Compare each user's shared volume size with their backend grant: after the
   upgrade the platform sizes every volume to its grant (a grant below the
   data makes the volume read/delete-only, it never stops anything).
3. Record `SELECT user_id, pool_id, limit_bytes, expires_at FROM
   iam.effective_pool_access ORDER BY 1, 2` and compare it after the upgrade:
   the migration converts every data-disk grant into a one-pool group and checks
   the effective coverage is unchanged, so no access lapse opens.

Shared backends come out of the migration disabled (no mount path): enable
each one (Shared backends → mount path, after its mount preview) when ready;
local data pools likewise, one disk at a time.

#### Before applying 000014 (disk quota)

`000014_disk-quota` replaces data-disk grants by one disk total per server
grant (system disks by committed size plus the data on the data disks) and
moves the data-disk list into bundles. It refuses to run (the Backend does not
start, the database is left as it was) while any bundle or grant override has
an unlimited system-disk quota, because the total has no unlimited value.
Before the upgrade, with the old release still running:

1. List them (read-only) and give each a size in the panel:
   `SELECT id, server_id, name FROM iam.grant_bundles WHERE root_disk_bytes IS NULL;`
   `SELECT id, user_id, server_id FROM iam.server_grants WHERE 'root_disk' = ANY (overridden) AND root_disk_bytes IS NULL;`
2. Nothing loses room or coverage: bundles get `disk_bytes = root_disk_bytes`
   (the system-disk quota stays as the system disks' own ceiling); a grant that
   overrode its system-disk quota overrides the total with the same value; a
   grant with data-disk grants overrides the total with its system-disk quota
   (or its live system disks, where they are over it) plus every group's
   limit, and its data-disk list with its pools, each capped at its group's
   limit. The migration checks the effective server and pool coverage is
   unchanged, so no access lapse opens, and no data volume gets a smaller quota.
3. Afterwards those grants carry overrides. To manage data disks in bulk, put
   the disks (and a total) into bundles and reassign the users with
   `replace` (or switch the overrides off): a disk both lists hold never lapses.

### Upgrading the proxies

`deploy/install-proxy.sh` restarts the proxy on every upgrade. Restarting the
HTTP proxy drops every tenant HTTP connection and WebSocket at once (clients
see a reset and must reconnect); restarting the SSH proxy drops every Jump
session. Upgrade them in a maintenance window that tenants know about, one
proxy kind at a time.

Upgrade the Backend before the proxies. A Backend accepts status reports from
an older HTTP proxy (without per-binding counters; its traffic just is not
counted), but an older Backend drops a newer proxy's status reports, so that
proxy is missing from the status page until the Backend catches up. Each HTTP
proxy process reports its own cumulative per-binding counters under a random
instance id; the Backend stores them per instance
(`interaction.http_proxy_binding_counters`), so restarting either side never
double counts, and folds instances silent for a day into one `archived` row
per binding.

The same holds for the SSH proxy and its connection history: a Backend accepts an older SSH proxy (it just records no history),
while an older Backend drops a newer SSH proxy's status reports and ignores
its `history` frames. Those records stay in the proxy's bounded outbox
(8192 records, oldest dropped first) until a Backend acknowledges them, so
upgrading the Backend soon after loses nothing; a proxy restart loses what
was still unacknowledged (the Backend closes such connections as `lost`).
History detail older than `ssh.proxyHistoryRetentionDays` (default 90) is
folded into `interaction.ssh_proxy_daily_usage` and deleted.

### Rotating secrets

Every value below is read at start-up, so a rotation is: change the value in
the secret store and in `config.yaml` / `.env`, then restart what reads it.
Restart the Backend with `docker compose --env-file .env up -d --force-recreate backend`
(a short API outage; agents and proxies reconnect on their own).

- **`auth.jwtSecret`** signs the short-lived access tokens. After a restart
  with a new value every outstanding access token is rejected, but sessions
  survive: refresh tokens are stored as hashes and do not depend on the secret,
  so each tab refreshes once and carries on (a refresh whose response was lost
  across the restart can sign that one tab out). To end every session as well,
  for example after a leak, stop the Backend, delete them, then start it with
  the new secret:
  `docker compose --env-file .env exec -T postgres psql -U postgres -d nyabase -c 'DELETE FROM iam.refresh_tokens'`.
- **`http.proxyToken` / `ssh.proxyToken`**: the Backend accepts exactly one
  token per proxy kind, so both sides change together with a short gap. Write
  the new token into each proxy's `/etc/nyabase/<kind>-proxy.env` (or its
  token file) without restarting it, restart the Backend with the new
  `config.yaml`, then immediately `systemctl restart nyabase-http-proxy` (or
  `nyabase-ssh-proxy`) on every proxy host. Until a proxy restarts, its
  reconnects are refused: the HTTP proxy serves its last snapshot for at most
  about five minutes (`NYABASE_HTTP_CONTROL_HOLD_MS`) and the SSH proxy keeps
  established sessions but refuses new Jump connections. The restart itself
  drops every tenant HTTP connection and WebSocket (HTTP) or every Jump session
  (SSH), as in an upgrade.
- **`NYABASE_DB_PASSWORD`**: set the new password with
  `docker compose --env-file .env exec postgres psql -U postgres -d postgres -c '\password nyabase'`
  (prompted, so it is not on a command line), put it into `NYABASE_DB_PASSWORD`,
  `DATABASE_URL` and the `pg_ops` password file, and recreate the Backend.
  **`POSTGRES_PASSWORD`** likewise with `\password postgres`; nothing but
  operators uses it.
- **`ssh.keyEncryptionSecret`** has no in-place rotation (there is no
  re-encryption); see **Lost `ssh.keyEncryptionSecret`** for replacing it.

After any rotation update the copy in the secret store (**Secrets are not in
the backup**).

### Data services

- Pin PostgreSQL to the current PostgreSQL 18 minor after staging its release
  notes and restore test.
- Upgrade one data service at a time. Take and verify backups before PostgreSQL
  or VictoriaMetrics changes.
- Production and CI images are pinned as readable tags plus immutable
  `sha256` manifests. Refresh a pin only after reviewing the upstream release,
  scanning/staging that exact digest, and rerunning the full Compose smoke;
  never update a tag while retaining an unrelated old digest.
- Never lower VictoriaMetrics retention or disk limits without checking
  current disk use and the resulting data-loss window.

Run the read-only PostgreSQL preflight before a major upgrade (with `pg_ops`
from **Backup and restore contract**):

```bash
pg_ops upgrade-preflight \
  --target-major 19 \
  --output "/backups/pg19-preflight-$(date -u +%Y%m%dT%H%M%SZ).txt"
```

It verifies client/server compatibility, performs a schema-only dump, and
fails on invalid indexes or prepared transactions. Then create and verify a
logical backup, restore it into a new target-major cluster, run migrations and
application readiness against the isolated target, and preserve the old
cluster unchanged as the rollback point. Switch application traffic only after
those checks. Rollback means reconnecting to the untouched old cluster before
any writes are admitted on the new cluster; after new-cluster writes begin,
restore/reconciliation is required rather than a blind version rollback.

## Measured performance gates

Do not call the deployment “optimal” without workload-specific measurements.
CI provides bounded regression gates, not a synthetic capacity claim:

- Backend tests run with at most four Vitest workers against PostgreSQL 18.
- A catalog test rejects foreign keys without a valid, non-partial leading
  index.
- Heartbeat tests prove high socket-heartbeat volume is coalesced into one
  durable write per approximately 30-second window while fencing remains
  generation-bound.
- CI builds the production image and verifies its non-root `10001:10001`
  runtime identity.
- The production Compose smoke sends a fixed-concurrency readiness workload
  through the built image and rejects any timeout or non-200 response.

For release sizing, capture representative `EXPLAIN (ANALYZE, BUFFERS)` output,
pool wait time, transaction latency, WAL bytes/second,
and end-to-end request percentiles at the expected concurrency. Store the raw
plans and workload description with the release record; thresholds must come
from the product SLO and measured baseline, not from this example deployment.

## Security

- The Backend runs NestJS 11 on Express 5. Express 5 parses query strings with
  the `simple` parser, so nested `a[b]=` query keys are not expanded; every
  query DTO is flat and `.strict()`. The remaining low esbuild advisory is
  limited to its Windows development server path and is not reachable in the
  Linux production image.
- Behind the TLS edge, set `server.trustedProxies` (`TRUSTED_PROXIES`) to the
  address the Backend sees the proxy connect from (see **TLS edge**; under
  Compose that is the `edge` network, not loopback). Without it every login
  appears to come from the proxy, so one client exhausting the per-address
  login limit blocks sign-in for everyone. Never trust a range that end users
  can send from directly. The proxy must overwrite, not append to, an
  untrusted inbound `X-Forwarded-For`.
- The panel is browser-only: there are no API tokens or API keys, and the only
  credential the HTTP API accepts is the browser session's short-lived access
  JWT (refreshed through the `HttpOnly` refresh cookie). Changing a password,
  an administrator resetting it, or disabling the user deletes their refresh
  sessions in the same transaction and invalidates outstanding access tokens.
  An access token is also checked against its session on every request, so
  signing out (or a detected refresh-token reuse) ends it at once.
  SSH public keys are kept across a password change; adding one requires the
  current password, and removing unknown keys is up to the user.
- Open browser consoles (`/ws/console`) are bound to the browser session that
  opened them. They close with WebSocket code `4401` when that session logs
  out (in any tab) or is revoked for refresh-token reuse, and when their user
  is disabled or deleted, changes role, or changes (or has reset) their
  password. A console never outlives its credential: before the access token
  expires the browser must re-authenticate it with a fresh token of the same
  session, otherwise it closes with `4408`.
- Login throttling is deliberately not per account, so nobody can lock a known
  user (or `admin`) out: failures are limited only per (client address,
  username) and per client address (IPv4 address or IPv6 /48, 10 and 30 per
  5 minutes), plus the global Argon2 concurrency gate shared out by the same
  buckets (`iam/login-throttling.ts`). A distributed set of source
  addresses can therefore still make many guesses per second against a known
  username, and can saturate the gate so that legitimate logins get `429`.
  Give every admin and user-admin account a long random password (a password
  manager's generated secret, not a memorable one).
- SSH public keys are globally unique: adding a key that any account already
  holds fails with `409 SSH_KEY_IN_USE` without revealing the owner.
- Browser sessions keep the refresh secret in the `__Host-nyabase_refresh`
  cookie (`HttpOnly`, `Secure`, `SameSite=Strict`, `Path=/`; the `__Host-`
  prefix stops sibling subdomains from overwriting it). Plain-HTTP development
  with `auth.cookieSecure=false` uses `nyabase_refresh` on `/api/auth`. The access token
  lives only in tab memory, and nothing credential-bearing is written to web
  storage. `/api/auth/login`, `/refresh`, and `/logout` require the
  `X-Nyabase-Auth: 1` header, which cross-site pages cannot send without a
  CORS preflight. Serve the SPA from the same site as the API (the bundled
  frontend does); a frontend on another site cannot use the cookie session.
- The Backend sends a strict Content-Security-Policy (`script-src 'self'`,
  `frame-ancestors 'none'`), `nosniff`, and related headers on every response.
  It does not send HSTS; enable HSTS at the TLS edge once every host under the
  chosen scope serves HTTPS.
- Only the Backend joins both the control-plane and telemetry networks.
- VictoriaMetrics publishes no host port (its API has no authentication) and
  runs with a read-only root filesystem, no capabilities and
  `no-new-privileges`. The image runs as root and owns `vm-data`; without
  capabilities that root can write only the files it owns.
- The Backend image runs as the dedicated unprivileged `10001:10001` identity.
  Writable mounts and temporary files must be owned by that identity; do not
  grant root merely to fix a mount-permission error.
- Its root filesystem is read-only, every Linux capability is dropped,
  `no-new-privileges` is enabled, and `/tmp` is a bounded `noexec` tmpfs owned
  by `10001:10001`. The configuration bind mount must remain readable without
  weakening those controls.
- Never publish the PostgreSQL port.
- The Backend connects as the non-superuser database owner `nyabase`; keep the
  superuser password (`POSTGRES_PASSWORD`) out of the Backend's configuration
  (see **Database roles**).
- Rotate `.env` and `config.yaml` credentials through the deployment secret
  mechanism used by the target environment (see **Rotating secrets**); do not
  commit either file. The exception is `ssh.keyEncryptionSecret`: it encrypts
  data at rest and has no in-place rotation (see the backup contract).
- Roles are `user`, `user_admin` (用户管理员) and `admin` (超级管理员), strictly
  nested. A user admin administers users (except admins; no role changes,
  creates plain users only), groups, every grant, every container (console
  included) and volume, and the 14-day purge; it sees the audit log, all
  intents except server and image ones, platform-wide usage and SSH connection
  history. Servers, images, shared backends, storage pools, IP pools, the
  firewall, proxy operations and system settings are admin-only.
- Audit retention (`audit.retentionDays`, `audit.retentionMaxEntries`) is set
  in the admin-only system settings page and cannot be set below 30 days or
  10,000 entries (0 disables that limit), so the trail cannot be purged.
- Each user holds at most 32 HTTP bindings and 64 active-or-draining hostnames.
  Admins can delete any user's binding from the HTTP proxy page; user admins
  can through the API (`DELETE /api/http-proxy/bindings/:id?scope=all`).
- Keep PostgreSQL TLS policy out of `DATABASE_URL`: URL-level `ssl`,
  `sslmode`, certificate and key parameters are rejected because
  `node-postgres` would otherwise let them override the fail-closed pool
  policy. Use `PG_SSL_MODE=verify-full` on routed production networks. For a
  private CA, mount its PEM bundle read-only into the Backend and set
  `PG_SSL_CA_FILE`. `PG_SSL_SERVERNAME` optionally selects the certificate
  identity checked against that CA; PostgreSQL TLS SNI remains the hostname in
  `DATABASE_URL`, so that hostname must still be accepted by the endpoint's TLS
  router. `PG_SSL_MODE=require` encrypts without authenticating the server and
  is reserved for explicitly trusted networks.
- To reach VictoriaMetrics from outside the Compose networks (a dashboard on
  another host, say), put an authenticating proxy such as `vmauth` in front of
  it, or set its `-httpAuth.*` and `-*AuthKey` flags; never publish 8428 as is.

## 授权失效与 14 天宽限

资源授权（服务器、数据盘池、共享后端）可授给用户或用户组，同一用户对同一资源可同时有多条授权。数据库视图
`iam.effective_server_access` / `iam.effective_pool_access` / `iam.effective_shared_backend_access` 按 (用户, 资源) 合并
**当前有效**（未过期）的授权，且只含 active 用户：配额逐项取最大（任一为 NULL 即不限；0 不是不限，数据库 CHECK
要求配额 `> 0`），GPU 白名单取并集，到期取最晚（任一不设期限则不过期）。所有授权判断只读这些视图，没有授权缓存。

用户失去覆盖（授权到期、删除授权、移出组、删除组、用户被禁用）后立即进入同一条 14 天宽限流程，撤销不会被拒绝：

- 台账 `control.access_lapses`（`user_id, resource_kind, resource_id, lapsed_at, stopped_at, purged_at`）记录宽限。
  `lapsed_at` 恒为检测时刻（处理器开台账行的那一刻），之后不再变化，不从原授权的 `expires_at` 倒推。
- 宽限开始即处置（`stopped_at` 记第一次处置时间）：
  - 服务器：停止该用户在其上运行中的容器；
  - 数据盘池 / 共享后端：把该用户在其上的卷从所有容器卸载（运行中的容器热拔，容器本身不停也不删）。
  若之后处置被绕过（管理员用 `scope=all` 又启动了容器或又挂上了卷），每轮都会再次处置。宽限内不能新建、启动、挂载。
- 处置不会卡在被搁置的容器上：停机与卸载的 intent 都带 `despiteAttention`，worker 对因 busy strikes 被搁置
  （needs attention）的容器照常执行。没生效的处置会重新下发——停机：容器期望 stopped 但实例最后观测仍在运行；
  卸载：挂载仍在 `detaching` 且没有待处理的 intent——在该容器最后一个 intent 结清 15 分钟后，之后按已下发的次数翻倍、
  封顶 4 小时（停机与卸载同一退避，见 `enforceStop` / `forceDetach`）。重新下发不清 needs attention，
  持续失败的容器对运维可见；清除后仍挂着的卷也按同样的退避继续卸载，直到卷能被销毁。
- 宽限期满（清除前在 IAM 锁下复核覆盖）：清除该用户在该资源上的资源（写 `purged_at`）；服务器 = 容器 + 本地卷，
  数据盘池 = 池上的卷，共享后端 = 后端上的卷（挂载过这些卷的容器保留）。清除后该用户在该资源上已无资源，台账行即被删除。
- 宽限内覆盖恢复（重新授权或重新启用用户）：台账行被删除，宽限取消；已停机的容器不会自动启动，已卸载的卷需要用户手动重新挂载。
- 处理器每分钟运行一次，并在 IAM 写操作与用户状态变更提交后立即唤醒；每个 (用户, 资源) 用 `reconcile_claims`
  租约（`resource_type = access_lapse`）串行。
- 用户被禁用与撤销走同一条流程：其名下资源按检测时刻开宽限、立即停机，14 天后清除。删除账号仍要求其名下没有任何资源
  （`USER_HAS_RESOURCES`）。
- 管理员（仅 admin 角色，因为会删除卷）可对某用户在某服务器上的资源手动清除：
  `POST /api/users/:userId/servers/:serverId/purge-resources`。

## 主机 Agent（每台 Incus 主机一个）

**Incus 主机必须专供 nyabase 使用**，不要在上面跑其他 Incus 负载。agent 的 policy（见下）
把 nyabase 限制在 `nyc-*` 实例与 `nyv-*` 卷上，保护的是宿主机，而不是 `default` project 里
非 nyabase 的实例、卷和镜像：Backend 仍能列出并读取它们，也能删除任意镜像与镜像别名。

Backend **不直连** Incus，也不主动连接任何主机。每台 Incus 主机运行
`nyabase-agent`（`packages/agent`），由它主动连到 Backend：

- 控制连接 `wss://<backend>/ws/agent`，以 `Authorization: Bearer <凭据>` 鉴权；
  Backend 只存凭据的 sha256。backend 发来的 Incus 请求、指标采集都走这条连接。
- 控制帧有界：Backend 发给 agent 的请求体最多 1 MiB（帧约 1.6 MiB），agent 回的 Incus
  响应体最多 16 MiB（帧约 22 MiB）。Backend 在解析前按大小把关：hello 最多 512 KiB；之后
  只有在等某个请求的回复时才接受大于 4 KiB 的帧，回复必须对应一个在等或刚放弃的请求，
  status 帧每分钟最多 30 个——违反者连接被关闭，一台主机让 Backend 解析的量不超过 Backend 自己请求的量。
- 每个 Incus WebSocket（事件、exec/控制台）由 agent 另开一条
  `wss://<backend>/ws/agent/stream?id=…` 回连，逐帧转发。
- 认证前的 `/ws/agent*` 升级只限制并发（每次凭据检查都要查库）：全局同时最多 64 个凭据查询
  在途，超出回 503（`Retry-After: 5`，agent 稍后重连）。不按客户端地址计失败、不封禁：
  同一 NAT 后（或 Backend 在未配置 `TRUSTED_PROXIES` 的代理后）的 agent 共用一个地址，
  凭据过期的 agent 或数据库故障都不会让健康的 agent 连不上。
- agent 经本机 `/var/lib/incus/unix.socket` 访问 Incus，不开监听端口，Incus 也
  不需要开 `core.https_address`、不需要任何 trust 条目。
- agent 是安全边界：每个请求先过 `packages/agent/src/policy.ts`。只允许操作
  `nyc-*` 实例与 `nyv-*` 卷；配置白名单；禁止 `raw.*`、特权容器、宿主路径设备、
  profiles、证书/服务器配置/网络/存储池写入；`security.idmap.isolated` 必须为
  true；网卡必须开 IPv4/MAC 过滤、`host_name` 为 `nyh*`（不再要求 `security.port_isolation`：
  同机容器默认互通，容器出站由下面的 `nyabase_firewall` 约束）；
  `volatile.*` 一律改回 Incus 当前值。白名单约束的是 Backend 能**改**什么：更新实例 / 卷时，
  与 Incus 当前值相同的配置键原样放行（例如存储池 `volume.zfs.*` / `volume.snapshots.*`
  默认值被 Incus 复制进每个新卷的 `zfs.*` / `snapshots.*`，Backend 读改写时会带回），
  新增或改值的键仍须在白名单内。即使 Backend 被攻破，也拿不到宿主机 root。
  Incus 操作（operation）只能读取 / 等待由经过 policy 的请求创建的那些（agent 记在内存里，
  24 小时或 4096 条后遗忘），其余一律按 Incus 的 404 回答；exec / 控制台的 operation
  WebSocket 同理，所以宿主机运维自己的 `incus exec` 既看不到也接不上。operation 不可列出、不可取消。
  事件流只开 `lifecycle` 类型，且只转发 `nyc-*` 实例与 `nyv-*` 卷的事件（只保留 action / source），
  宿主机上其他负载的事件、日志事件与 operation 元数据（其中有 exec 的 fd 密钥）都不出主机。
- agent 常驻维护 nft 表 `bridge nyabase_guard`：在 `nyh*` veth 上双向丢弃所有
  IPv6 与 802.1Q/802.1ad 帧（不依赖 `br_netfilter`，与 Docker 的 iptables 规则不
  冲突），并以 `nyabase_node_ipv6_guard_present` 上报；预检要求它为 1。
  这是安全不变量，由 agent 自己执行：
  - 校验（缺失或不完整就补回）发生在：unit 的 `ExecStartPre=… guest-guards`（unit 排在
    `incus.service` 之前，开机时 Incus 恢复运行的容器之前表已在位）、agent 启动、每 10 秒、
    以及 `nft monitor` 报告任何规则集变化（防火墙重载、`nft flush ruleset`）之后约 200 ms
    （补回本身也是一次变化；若补回后仍校验不过，监视触发的校验逐次加倍间隔、最长 60 秒，不会空转）。
  - 会让客户网卡接通的请求——`start` / `restart` / `unfreeze`、`start: true` 的创建、
    给未停止的实例新增或修改网卡——转发前再校验一次；不在位就拒绝
    （`AGENT_IPV6_GUARD_MISSING`，可重试，intent 按退避重试，不会失败）。停止、删除、卸载照常。
  - 状态随 hello 与之后的 status 帧上报：服务器详情「主机 Agent」卡片实时显示
    「IPv6 拦截已就绪 / 缺失」与原因；恢复时 Backend 立即唤醒该服务器的 reconcile。
  - 已在运行的容器在表被删到补回之间没有这层保护（有 `nft monitor` 时约 200 ms，
    否则最长 10 秒）；持续补不回来（例如 nft 不可用）时卡片会一直显示缺失，需要人工处理。
- agent 还常驻维护 nft 表 `bridge nyabase_firewall`：容器出站防火墙（规则在前端「网络 → 防火墙」
  按服务器关联）。表挂在 bridge 族的 prerouting（优先级 -190，bridge 族只有这里能 `reject`），只匹配
  从 `nyh*` veth 进来的帧，即容器发出的包，不论去往宿主本机、同机容器还是局域网 / 外网；入站不限制。
  规则无状态（被禁网段主动连入时，容器的回包同样被拦），按优先级第一条命中生效，都不命中放行；
  不自动放行任何地址（DNS、网关、宿主本机都不例外）。IPv4 与 ARP 以外的帧（VLAN / QinQ、PPPoE、
  MPLS、IPv6 等）一律丢弃，不依赖 `nyabase_guard`。`reject` 对 TCP 回 RST，UDP 回端口不可达，
  协议为全部时其余回 ICMP admin-prohibited。
  管理员规则之前还有一组写死在 agent 里的二层防护（每台服务器都有、不可配置，任何规则都放行不了它们拦的帧；
  fail-closed 表本来就全丢）：
  - 广播只放行 ARP，每块网卡每秒 20 个（突发 100），超出丢弃；其他广播与全部组播帧丢弃
    （mDNS / LLMNR / SSDP / NetBIOS 广播 / VRRP / STP / LLDP 等），单播帧里的 `224.0.0.0/3`
    （组播、255.255.255.255、E 类）也丢弃。容器里依赖组播或广播的服务发现不可用，需改成单播 / 静态地址。
  - DHCP（UDP 目标端口 67 / 68，服务端、客户端、中继）一律丢弃：容器地址是静态的，这只防冒充 DHCP 服务器。
  - 未知单播：发往交换机不认识的 MAC 的单播会泛洪到整个网段。agent 在 bridge 的 forward / output 钩子上
    （排在 Incus MAC 过滤之后，所以容器伪造的源 MAC 学不进来）从发往容器的帧学习源 MAC：网关、宿主、同网段主机、
    同机容器只要回过 ARP 或流量就被学到。学到的 MAC 保留 5 分钟：ARP 帧每次都顺延，其他帧只在不存在时加入
    （热路径上只查不写），过期后该站的下一帧即重新加入。容器发往学到的 MAC 的帧不限；发往其余 MAC 的帧
    每块网卡每秒 20 个（突发 200），超出丢弃。容器总是先 ARP 再发，对端的应答就让它被学到，容器的邻居探测
    （约每分钟一次单播 ARP）也让单向 UDP 的对端保持学到，所以正常通信不受影响；只有向从不给本机容器发帧、
    也不应答 ARP 的 MAC 发包（例如容器里写死的静态邻居）会被限速。
    表被重写（规则变更、agent 重启、被篡改后补回）时记录清空，对端下一帧（入站流量、TCP 应答、ARP）即重新学到，
    之间发往它的帧占用上述额度：以单向 UDP 为主的容器最多要等到下一次邻居探测（数十秒）。
  这些额度与学到的 MAC 存在表内的动态集合里，随流量变化，所以下面的校验用 `nft -t`（不列集合元素）。
  这些写法需要 nftables ≥ 1.0（`typeof` 动态集合、集合内 `limit`、`nft -t`）：已在 nft 1.0.2 + 内核 6.8
  （Ubuntu 22.04 HWE，生产各主机）与 nft 1.1.3 + 内核 6.12（Debian 13）上验证。更老的 nft 加载不了任何文档，
  agent 会退回 fail-closed 表、容器出站全断，所以新主机先确认 `nft --version`。
  同样由 agent 自己执行：
  - 下发：Backend 经控制连接的 `firewall.apply` 发来该服务器的规则文档（带摘要）。agent 校验格式后
    先 `nft -c` 预检，通过才原子写入 `/var/lib/nyabase-agent/firewall.json`（0600，同时记 server id），
    再在一个 nft 事务里整表替换；格式错误或预检不过回 `bad_request`，旧表与旧文档保持不变。
    多个 `firewall.apply` 按到达顺序逐个处理。
  - 校验：agent 记住当前文档最近一次成功应用后的 `nft -t list table` 输出，之后逐字比较，不一致或缺失就
    重新应用。时机与 `nyabase_guard` 相同（启动、每 10 秒、`nft monitor` 报告变化后；两张表共用一个
    monitor 进程，但各自去抖、各自退避，一张补不回来不会拖慢另一张）。宿主上 `nft flush ruleset`
    （例如 Debian 默认 `/etc/nftables.conf` 的 `systemctl reload nftables`）会同时删掉两张表，补回前
    （通常约 200 ms）容器出站不受防火墙约束：不要在有客户的主机上随意重载宿主防火墙。
  - 分片：带端口的规则只能匹配首片（后续分片没有端口）。放行规则因此额外放行该协议发往同一目标的
    后续分片，否则超过 MTU 的数据报会被后面更宽的拒绝规则截掉尾部；没有首片的分片无法重组，不构成绕过。
  - 开机：`ExecStartPre=… guest-guards` 在 Incus 启动前按 `firewall.json` 恢复表（只读状态目录，
    不连 Backend）；agent 主进程启动时同样先恢复再连 Backend。没有文件、文件损坏、文件属于另一个
    server id（重新接入过）或文档无法应用时，装 **fail-closed** 表：丢弃容器发出的一切帧（含 ARP），
    直到 Backend 下发文档（没有关联规则的服务器收到的是空文档，同样解除 fail-closed）。
    `ExecStartPre` 失败（例如 nft 不可用；`-` 前缀，尽力而为）时 Incus 仍会启动并自己恢复容器，
    这些容器不经过 agent，没有这层保护——此时卡片显示防火墙缺失，需要人工处理。
  - 门禁：与 IPv6 拦截相同的那些接通网卡的请求，转发前还要求防火墙在位：有文档、表校验一致，且
    Backend 在**当前这条控制连接**上下发过它（每次连上 Backend 都会立刻重发一次；摘要相同只校验、
    不重写 nft）。否则拒绝（`AGENT_FIREWALL_MISSING`，可重试）。所以 agent 离线期间新增的规则不会被
    它保存的旧文档放过；重连后数秒内恢复。
  - 状态：hello 与 status 帧上报 `firewall {present, digest, error}`（status 帧最少间隔 3 秒，期间的
    变化合并为一帧最新状态），并以 `nyabase_node_firewall_present` 上报；服务器详情「主机 Agent」卡片
    与防火墙页显示同步状态与原因。
  - **一台主机只能运行一个 agent**：表注释记着写入者的 server id 与内容
    （`nyabase egress server=<id> digest=<摘要|fail-closed>`）。定时 / monitor 校验发现表属于另一个
    server id 时不重写，只报错 `nyabase_firewall is owned by server <id>`（两个 agent 不会互相覆盖空转）；
    Backend 下发与启动恢复总是接管。

### 接入（enrollment）

1. 管理员在前端添加服务器（或 `POST /api/servers`），响应里带一次性接入令牌
   `nyae.…`（24 小时有效，只显示一次，库里只存摘要）。之后可用
   `POST /api/servers/:id/agent-enrollment {expectedRevision}` 重新签发；
   重新签发不会断开正在运行的 agent。
2. agent 首次启动时用令牌调用 `POST /api/agent/enroll`，换得长期凭据 `nyak.…`，
   保存在 `/var/lib/nyabase-agent/credential`（0600）。之后令牌不再被读取。
3. 新 agent 用令牌接入成功会替换凭据并断开旧连接。若要在已接入过的主机上
   重新接入：停 agent、删 `/var/lib/nyabase-agent/credential`、写入新令牌后再启动。
4. 凭据泄露时：重新签发（`POST /api/servers/:id/agent-enrollment`，即轮换）
   只换接入令牌，**不会**吊销当前的 `nyak.…` 凭据；旧凭据一直有效，直到新令牌
   被 `POST /api/agent/enroll` 兑换成功。要立即吊销，签发新令牌后马上在该主机上
   按第 3 步用它完成接入：兑换成功的那一刻旧凭据失效、旧连接被断开。主机已不可用时
   改为删除该服务器（还有容器 / 本地卷时需要 `?force=true`，见上文删除服务器的说明）。

### 构建与安装

在仓库里构建一个自包含的 agent 包（`dist`、`package.json`、`build-info.json` 和运行时依赖
`@nyabase/common` / `zod` / `ws`），不要手工拼 `node_modules`，也不要用 `pnpm deploy`（它按
`.gitignore` 丢掉 `dist/`）：

```bash
pnpm build:agent-bundle            # = bash scripts/build-agent-bundle.sh [--skip-build] [<out>]
# -> dist-agent/nyabase-agent-<版本>.tar.gz（顶层目录 agent/），版本形如 0.1.0+g<commit12>[.dirty]
```

同一提交、干净工作区构建出的 tarball 字节相同（排序、提交时间作 mtime、无属主）；
lab e2e（`tests/e2e/lib/up.sh`）用的也是这个脚本。agent 在 hello 里上报这个版本，服务器详情
「主机 Agent」卡片显示它，启动日志第一行也会打印版本、协议号与提交。

```bash
sudo useradd --system --no-create-home --home-dir /nonexistent \
  --shell /usr/sbin/nologin nyabase-agent
sudo install -d /opt/nyabase
sudo tar -xzf nyabase-agent-<版本>.tar.gz -C /opt/nyabase     # -> /opt/nyabase/agent
sudo install -D -m 0644 deploy/nyabase-agent.service /etc/systemd/system/nyabase-agent.service
sudo install -d -m 0755 /etc/nyabase   # the proxy user must read a CA file kept here
sudo tee /etc/nyabase/agent.env >/dev/null <<ENV
NYABASE_BACKEND_URL=https://nyabase.example.com
NYABASE_AGENT_ENROLLMENT_TOKEN=<控制台显示的一次性令牌>
# NYABASE_BACKEND_CA_FILE=/etc/nyabase/backend-ca.pem   # 私有 CA 时
ENV
sudo chmod 0600 /etc/nyabase/agent.env
sudo systemctl daemon-reload
sudo systemctl enable --now nyabase-agent
```

`NYABASE_BACKEND_URL` 必须是 `https://`（经 TLS 边缘）；只有 Backend 主机为 loopback
（`localhost`、`127.0.0.0/8`、`::1`）时才接受 `http://`，否则 agent 拒绝启动。设置
`NYABASE_BACKEND_CA_FILE` 时也必须是 `https://`。

unit 以 `nyabase-agent` 用户运行，附加 `incus-admin` 组（访问 Incus socket），
只保留 `CAP_NET_ADMIN`（维护 `nyabase_guard` 与 `nyabase_firewall`、读取 `bridge incus`）和 `CAP_DAC_READ_SEARCH`
（读 Incus 0700 的 `storage-pools/<cephfs 池>/custom/` 下平台卷的 `ceph.dir.rbytes`，见下文共享卷用量）。
需要 Node.js 20+ 和 `getfattr`（`attr` 包，Zabbly 的 Incus 包已依赖它）。
`nvidia-smi` 需要 `video`/`render` 组时自行追加 `SupplementaryGroups`。

### 升级与版本匹配

Backend 与 agent 只在 **agent 协议号**（`AGENT_PROTOCOL_VERSION`，`@nyabase/common`）相同时
通信。协议号同时约定控制帧格式和 agent 策略（`policy.ts`）接受什么：任何一边的改动可能让另一
版本拒绝对方的请求时就会递增（`packages/agent/src/protocol-freeze.test.ts` 固定了这些源文件）。
协议号不同的 agent 发来 hello 时，Backend 以 close 4426 拒绝，服务器保持 `unreachable`，
`lastError` 写明双方的协议号与 agent 版本；agent 日志打印同样的原因，每分钟重试一次。

- **协议号不变的升级**：Backend 与 agent 可以按任意顺序、逐台升级。
- **协议 3（本版本，容器出站防火墙）**：**先升级 Backend**，再逐台升级 agent，每台都重新安装
  unit 文件（`ExecStartPre … guest-guards`，排在 `incus.service` 之前；旧的 `ipv6-guard` 仍是它的
  别名）后 `systemctl daemon-reload`。新 agent 首次启动时还没有 `firewall.json`，装的是 fail-closed 表：
  **该主机所有容器的出站（含 ARP）中断**，直到它连上 Backend 并收到第一份文档（通常数秒内）。
  所以只在 Backend 已升级、可达时升级 agent，一台确认卡片显示防火墙已同步后再升级下一台。
- **CephFS 用量与卷设备限速（协议仍为 3）**：Backend 与 agent 仍可按任意顺序升级；共享卷的真实用量
  要等每台 CephFS 执行器的 agent 都升级、并**重新安装 unit 文件**（新增 `CAP_DAC_READ_SEARCH`）后才有，
  在此之前这些卷的用量显示为未知、缩容被拒（`VOLUME_USAGE_UNKNOWN`），与升级前一样不能缩容。
  新 Backend 不再给卷设备设 `limits.read/write`：首次全量扫描会把仍带这两个键的运行中容器按漂移改写
  （审计 `container.drift_corrected`，这次是预期的）。如果某个运行中的容器挂着带限速的本地卷，
  这次改写本身也会撞上同一个 Incus 缺陷而失败，停掉该容器后它会在停机状态下完成；
  已因 `Invalid block device "tmpfs"` 被搁置（needs attention / failed）的容器全量扫描会跳过，
  停机后在面板重试它的 intent。
- **出站二层防护（协议仍为 3，只改 agent）**：逐台升级 agent 即可，不用重装 unit、不碰 Backend。
  新 agent 启动时重写 `nyabase_firewall`（加上广播 / 组播 / DHCP / 未知单播防护，见上文），容器出站不中断
  （发往尚未重新学到的 MAC 的帧在最初片刻占用未知单播额度）；
  尚未升级的主机保持旧表。升级后容器里依赖组播或广播的服务发现（mDNS、SSDP、组播集群发现等）不再可用。
- **协议号变化的升级**（发布说明会写明）：在同一个维护窗口里升级 Backend 和全部 agent。
  先升级 Backend 时，未升级的服务器显示上面的协议错误；先升级 agent 时，旧 Backend 只会以
  1008 关闭新 agent 的连接（agent 日志 `control connection closed (1008 expected hello)`）。
  两种情况下都只是该服务器暂停 reconcile：容器照常运行，intent 等连上后重试，不丢东西。
  建议先升级 Backend，这样每台还没升级的服务器都能在控制台看到原因。

**重启 / 升级 agent 会发生什么**：控制连接断开，服务器标为 `unreachable`，进行中的 Incus
请求以 `SERVER_UNREACHABLE` 失败并稍后重试；经这台 agent 转发的 exec / 控制台会话随之关闭；
容器、卷与 nft 表 `nyabase_guard` / `nyabase_firewall` 都不受影响（agent 退出时不删除它们，启动时
按本地状态重新校验）。重连前后的数秒里接通网卡的请求以 `AGENT_FIREWALL_MISSING` 拒绝并重试，
直到 Backend 在新连接上重新下发防火墙文档。
agent 重连后服务器恢复 `online`，刷新清点并触发全量扫描。替换 `/opt/nyabase/agent` 时先解压到
新目录再整体替换，然后 `systemctl restart nyabase-agent`；凭据在 `/var/lib/nyabase-agent`，不受影响。

### 指标

Backend 的 `NodeMetricsScrapeService` 每 15 秒经控制连接请求一次
`metrics.collect`（主机、cgroup、GPU、nft、IPv6 拦截与出站防火墙状态），写入 VictoriaMetrics
并更新服务器的 `metricsHealth`。agent 断开时服务器标记为 `unreachable`，重连后
自动恢复并刷新 CPU 拓扑、GPU 与存储池清点。agent 一直连着、但 reconcile 因 Incus 超时等把服务器标成
`unreachable` 时，Backend 经 agent 按退避（15 秒起、翻倍、最长 5 分钟）探测 Incus，成功即恢复 `online`
并触发全量扫描，不需要人工干预。

### 容器资源约束

- **CPU**：授权给整数核数（`cpuCores`，NULL = 不限）。Backend 为每个（服务器, 用户）
  分配一组逻辑 CPU（`control.user_cpu_sets`：尽量不与其他用户重叠、超线程成对、
  同 NUMA），该用户在该服务器上的所有容器都绑定到这整组核（`limits.cpu` 一律为
  cpuset），合计最多用满这组核。服务器的 `reservedCpus` 永不分配给容器；修改后所有
  容器在线改绑。不限核的用户绑定全部未预留的核。
- **内存**：每个容器单独设大小，但（用户, 服务器）的总和不超过授权。
- **统一限额**（系统设置，在线生效）：`containers.processLimit`（`limits.processes`）、
  `containers.networkIngressMbit` / `networkEgressMbit`（网卡 `limits.ingress/egress`）、
  `containers.diskReadMBps` / `diskWriteMBps`（只设在系统盘 `root` 的 `limits.read/write` 上）。
  cgroup `io.max` 按底层块设备生效，同一块盘上的本地卷读写也计入这个限额；放在**另一块盘的池**上的
  本地卷不限速，CephFS 共享卷没有块设备，也不限。卷设备上不设 `limits.*`：Incus（7.4–7.5.1，
  `device/disk.go` 的 `getDiskLimits`）为自定义卷找块设备时用的是 tmpfs 上的空暂存目录，运行中的实例
  只要挂着带限速的卷，之后每次重算限速（系统盘扩容、热挂其他卷、部分启动）都报
  `Invalid block device "tmpfs"`。
- **共享卷用量**：Incus 的 cephfs 驱动把卷的配额（`ceph.quota.max_bytes`）当作用量返回。agent 转发
  `GET /1.0/storage-pools/<cephfs 池>/volumes/custom/nyv-*/state` 时把 `usage.used` 换成该目录的
  `ceph.dir.rbytes`（CephFS 配额据以执行的同一个值），并加上 `usage.nyabase_used_source`；Backend 只信任带这个
  标记的 CephFS 用量，没有标记（旧 agent、读取失败、超过 3 秒）时按「未知」处理：面板不显示用量，
  缩容准入被拒（`VOLUME_USAGE_UNKNOWN`）；已准入的缩容在执行时读不到用量会先重试几次再回退。
  `rbytes` 由 MDS 延迟汇总，另一台客户端尚未刷回的数据可能暂时没有计入（CephFS 配额本身也按这个值
  执行）；万一缩到实际数据之下，结果是该卷写入报 `EDQUOT`，数据不会丢。
- **隔离**：`security.idmap.isolated=true`（每个容器独立 uid 段，需要 `/etc/subuid`
  给 root 足够的范围），自定义卷 `security.shifted=true`，同一用户的容器共享卷时
  属主一致；网卡不开 `security.port_isolation`（同机容器互通）；出站由 `nyabase_firewall` 约束；
  IPv6 由 `nyabase_guard` 禁用。
- **漂移**：全量扫描比较实例的全部配置（只放过 `volatile.*`、`image.*`）与全部设备，
  设备键双向比较，`profiles` 必须为空；有差异就整份写回并记审计
  `container.drift_corrected`。

### GPU 直通（NVIDIA）

GPU 是平台内置功能，不是插件。管理员在服务器详情的 GPU 标签页（或
`PATCH /api/servers/:serverId/gpu`，body `{"enabled": true}`）为单台服务器
启用；`GET /api/servers/:serverId/gpu` 返回开关、预检健康
（`runtimeReady` / `nvidiaCardCount`）、占用数与本机前置条件检测（Incus 资源、NVIDIA
卡、驱动、Container Toolkit），检测不通过不会阻止启用。持有 GPU 的容器存在时无法关闭
（`GPU_OCCUPIED`）。卡清单来自 `GET /api/servers/:serverId/gpus`（默认 `scope=mine`，按服务器授权过滤）与
`GET /api/servers/:serverId/gpus?scope=all`（管理员，全部卡）；容器通过创建请求的
`gpuPciAddresses` 或 `PATCH /api/containers/:id/gpus` 绑定，改动 GPU 需先停止容器。
GPU 与 CPU 一样是共享的：同一张卡可以同时绑定到任意多个容器（授权是唯一的边界，不按卡排他）；
占用数按卡去重计数。
授权用服务器授权的 `gpuPciAddresses`（空数组表示无 GPU 权限）。

## 容器脚本

管理后台「容器脚本」（或本地 `nya script`）以 root 在容器里执行管理员的脚本，可带文件。
触发方式：立即（发布时范围内的容器）、新容器、每次开机（平台在容器开机完成后执行，
不在开机流程里；需要严格开机时序就用「执行一次」装一个 systemd unit）。

- guest 需要 `/bin/sh` 与 coreutils（`timeout`、`install`、`tail`）；有 `flock`、`systemctl`
  时还会串行化残留的执行、等开机完成。Nyabase 的 workload 镜像都满足。
- 运行目录在 guest 的 `/var/lib/nyabase/script-runs/<run id>/`，结束后删除，残留的 7 天后清掉。
- 脚本须幂等：失败、超时、中断（容器重启、Backend 重启后找不到结果）都会按 1 / 5 / 15 分钟退避重试，
  用完次数停在「失败」等人工重试；本版本失败的容器数到阈值（默认 3）脚本自动暂停。
- 文件上传走 `POST /api/admin/container-scripts/blobs`（原始字节，单个 ≤ 16 MiB）：反代要给这个路径
  放行 16 MiB 以上的请求体（见上面 nginx 示例的 `client_max_body_size 17m`）。其余 JSON 请求 ≤ 256 KiB。
- 并发：系统设置「容器脚本同时执行数」全平台默认 8、每台服务器默认 2，不占 reconcile 的槽位。
- 暂停、归档只停止以后的执行，不撤销已经做过的修改。

## 容器巡查（可选，P0 影子模式）

巡查器（`packages/inspector`）只读地观察容器里跑着什么，只记录、只告警，不做任何处置。由三部分组成：每台 Incus 主机一个 `nyabase-sensor`、
manager 上的 Compose 服务 `inspector`（profile `inspection`）、它经宿主机 Docker 启动的沙箱 analyzer（`--network none --read-only`）。
Backend 只多一个配置项 `inspector.token`（`INSPECTOR_TOKEN`），为空时整个功能关闭。

### 部署 manager 侧

1. 在 runner 上从发布提交的干净工作树构建两个镜像并导入 manager：
   `docker build -f deploy/Dockerfile.inspector --build-arg NYABASE_VERSION=<sha> -t nyabase-inspector:<sha> .`，
   `docker build -t nyabase-analyzer:<sha> tools/analyzer`，然后 `docker save … | gzip | ssh … docker load`。
2. 数据目录（制品、YARA 规则副本、模型网关 env 文件）：`install -d -m 0700 -o 10002 -g 10002 /var/lib/nyabase-inspector`。
   它在宿主机与容器里是同一路径，analyzer 容器从这里挂载待分析的文件。
3. `deploy/.env` 加上 `COMPOSE_PROFILES=inspection`、`NYABASE_INSPECTOR_VERSION`、`INSPECTOR_TOKEN`（`openssl rand -hex 32`，
   Backend 与巡查器共用）、`INSPECTOR_DB_PASSWORD` 与 `INSPECTOR_DATABASE_URL`、`INSPECTOR_PUBLIC_URL`（传感器访问的 TLS 地址）、
   `DOCKER_GID`（`getent group docker | cut -d: -f3`）。见 `.env.example` 末尾。
4. `deploy/inspector.yaml` 从 `inspector.example.yaml` 复制，`analyzer.image` 写本次的 `nyabase-analyzer:<sha>`；
   `chown 10002:10002`，`chmod 0400`。启用模型调查时，`model.env`（`LITELLM_BASE_URL`、`LITELLM_API_KEY`）放在数据目录里，同样 0400 / 10002。
5. TLS 边缘把 `/api/sensor/` 转给巡查器（制品上传可达数百 MiB，不缓冲）：

   ```nginx
   location /api/sensor/ {
       proxy_pass http://127.0.0.1:8480;
       proxy_http_version 1.1;
       proxy_set_header Host $host;
       client_max_body_size 800m;
       proxy_request_buffering off;
       proxy_read_timeout 600s;
       proxy_send_timeout 600s;
   }
   ```

6. `docker compose --env-file .env up -d`：建 `nyabase_inspector` 角色与库（`postgres-inspector-role`），启动巡查器，
   Backend 因环境变化重建以读到令牌。巡查器连上后管理后台「巡查」页面可用；未连接时这些页面返回 503 `INSPECTOR_UNAVAILABLE`。
7. （可选）导入平台镜像清单，系统镜像里的二进制按 sha256 直接判定为正常：把 `by: "image"` 的 JSONL 放进数据目录，
   `docker compose run --rm --no-deps inspector image-verdicts import /var/lib/nyabase-inspector/<file>.jsonl --config /etc/nyabase/inspector.yaml`。

### 安装传感器

管理后台「巡查 → 传感器」生成一次性接入令牌（24 小时），每台主机一个，然后在主机上以 root 运行：

```bash
./install.sh --inspector https://<manager> --token nyie.… --ca /etc/nyabase/backend-ca.pem --binary ./nyabase-sensor
```

`install.sh` 与 `nyabase-sensor.service` 在 `tools/sensor/deploy/`，二进制用 `tools/sensor/Dockerfile` 构建（静态 musl）。
单元以 `nyabase-sensor` 用户运行，只有 `CAP_SYS_PTRACE` 与 `CAP_DAC_READ_SEARCH`，`CPUQuota=50%`、`MemoryMax=512M`，只读 `/proc`，
从不进入容器的挂载命名空间、不执行容器里的任何文件。重新运行 `install.sh` 会更新二进制与单元，凭据存在时不会重新接入（`--reenroll` 才会）。
卸载：`systemctl disable --now nyabase-sensor`，删除 `/usr/local/bin/nyabase-sensor`、`/etc/nyabase-sensor`、`/var/lib/nyabase-sensor`，并在后台吊销该传感器。

### 升级与回滚

巡查器与 Backend 版本独立：改 `NYABASE_INSPECTOR_VERSION` 后 `docker compose up -d --no-build inspector`。它自己的库只追加迁移（`packages/inspector/migrations`）。
关闭：先 `docker compose --profile inspection rm -sf inspector`（关掉 profile 的服务不算 orphan，`up -d --remove-orphans` 不会停它，而它挂着 docker socket），
再删掉 `COMPOSE_PROFILES`、清空 `INSPECTOR_TOKEN` 并 `docker compose up -d`（Backend 重建），去掉 nginx 的 `location /api/sensor/` 并 reload，
最后在各主机上按上文卸载传感器（传感器连不上巡查器时只会按退避重试，不影响主机，但没有理由留着）。

## Workload images

`incus.imageSourceServer` 指向 Nyabase 烘焙 catalog（`ubuntu/24.04` 不是
linuxcontainers 原样盘）。添加镜像只提交 `{ alias }`；控制面写入
`loginUser=root` 与 `networkManagedExternally=true`。

`incus.imageSourceServer` / `incus.preflightSourceServer` 必须是 https 的
simplestreams 地址（不带账号密码、query、fragment）；内网镜像站用 IP 或内网域名
（`https://10.0.0.8:8443`、`https://mirror.internal/images/`）都可以。设置校验与
agent policy 用同一条规则（`@nyabase/common` 的 `imageSourceServerProblem`），
能保存的地址 agent 就不会拒绝拉取。

开放 create 之前：

1. catalog 已发布烘焙 squashfs；`preflightImageFingerprint` **非空** 且等于
   该 combined squashfs 指纹。
2. 镜像已 assign 到服务器，`managed_fingerprint` 等于 catalog。
3. 服务器 preflight 通过。

**版本**：catalog 只列每个镜像的最新版本。「拉取最新版本」（`POST /images/:id/repull`）
把镜像切到 catalog 当前指纹，新建容器用它；已有容器不动，各服务器上的旧版副本保留
（去掉别名），因为容器丢失实例时要从本机按指纹重建，而 catalog 已经拿不到旧版。
镜像详情的「版本」页（`GET /images/:id/versions`）列出每个版本和由它创建的容器；
不是当前版本、且没有任何容器（任何阶段，包括 failed / 被搁置的）用它时，
`DELETE /images/:id/versions/:fingerprint` 删除这个版本（`infra.image_versions.deleted_at`）。
副本由每台服务器的全量扫描移除，且只移除 nyabase 在**这台**服务器上拉取过的副本（`infra.image_copies`，
ensure 成功时记录；宿主机主人自己缓存的镜像即使指纹相同也不碰）。仍是某个镜像的当前指纹、被本机分配管理 / 观测、
被本机容器引用、是仍分配到本机的镜像的未删除版本、或等于 `incus.preflightImageFingerprint` 时保留。
所以取消分配、删除整个镜像后，本机没有容器使用的旧版副本也在之后的扫描中移除；离线或忙的服务器之后补上。
每个副本在删除前一刻复核一次（不在 Incus 调用期间持有事务或行锁）；恰好在这一瞬间 repull 回到该指纹时，下一次扫描的 ensure 会重新拉取。
旧版不会自动删除；重新拉到已删除的指纹会把它恢复为版本。

catalog DTO 的 version 字符串是 bake serial（`v20260921_nb01`），不是项目
`version: 2`。回滚发更新日期的新 `bake.serial`，不要复用更旧的 YYYYMMDD 键。

## Live lab e2e

`tests/e2e/` holds the live scenario tests (not run in CI; CI runs
`pnpm e2e:check`). They start their own control plane, never the production one:

- `pnpm e2e:up` refuses to start while another nyabase agent unit is active on a lab
  host (one agent per host owns `bridge nyabase_firewall`), then builds the Backend and both proxies, creates a fresh database
  `nyabase_e2e_<run id>` on the PostgreSQL given in `tests/e2e/lab.env`, generates
  the four boot secrets and starts a single-process Backend (clean environment,
  `NYABASE_CONFIG_FILE` pointing at a missing file) plus the two Rust proxies on the
  configured ports, registers the lab servers, starts a run-scoped agent on each
  lab host (through an ssh reverse tunnel) that enrolls with the server's one-time
  token, then finishes the registration and writes `state.json` in the run directory.
- `pnpm e2e:run [word...]` runs the `scenarios/*.test.ts` files (all, or those whose
  name contains one of the words).
- `pnpm e2e:down` stops the processes and, on each lab host, deletes only instances
  labelled with the run's server ids, volumes the run's database recorded, the run's
  agent unit and the agent's nft tables (`nyabase_guard`, `nyabase_firewall`, once no
  other agent runs there); then drops the database and
  removes the run directory. It is safe to repeat after a partial `up`.

Inputs are documented in `tests/e2e/lab.env.example`; the full description is in
`tests/e2e/README.md`.
