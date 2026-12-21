---
sidebar_position: 26
title: 'Environment Variables'
description: 'Supported backend and frontend environment variables in Libre WebUI.'
slug: /ENVIRONMENT_VARIABLES
keywords:
  [
    libre webui environment variables,
    configuration,
    env,
    docker env,
    kubernetes config,
    api keys,
  ]
---

# Environment Variables

This page lists the supported operator-facing environment variables read by
the current Libre WebUI backend, frontend, and maintenance scripts. Internal
test-only canaries are intentionally omitted.

## Backend Server

| Variable                           | Default                                                  | Purpose                                                                                       |
| ---------------------------------- | -------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| `NODE_ENV`                         | `development`                                            | Runtime mode                                                                                  |
| `PORT`                             | `3001` in dev, `8080` in production                      | Backend HTTP port                                                                             |
| `TRUST_PROXY`                      | unset (`0` in Helm)                                      | Exact trusted reverse-proxy hop count used to derive the client address                       |
| `CORS_ORIGIN`                      | local dev origins                                        | Comma-separated exact browser origins; `*` allows any valid origin                            |
| `SERVE_FRONTEND`                   | unset                                                    | Serve built frontend from backend when `true`                                                 |
| `DOCKER_ENV`                       | unset                                                    | Enables Docker-oriented behavior when `true`                                                  |
| `DATA_DIR`                         | `backend/data`; `~/.libre-webui` in the packaged CLI     | Persistent data directory                                                                     |
| `PLATFORM_PREFLIGHT_TMP_DIR`       | `backend/temp/preflight`; user cache in the packaged CLI | Scratch space for a private DB/WAL startup inspection copy; size it for the database plus WAL |
| `PLUGIN_UPLOAD_TEMP_DIR`           | `libre-webui-plugin-uploads` under the OS temp directory | Scratch space for in-flight plugin uploads                                                    |
| `PLUGINS_DIR`                      | `$DATA_DIR/plugins`                                      | Writable directory for installed/customized plugins                                           |
| `BASE_URL`                         | `http://localhost:3001`                                  | Base URL used for OAuth callback defaults                                                     |
| `LOG_LEVEL`                        | `info` (`warn` in tests)                                 | Backend log level                                                                             |
| `LOG_FORMAT`                       | `text`                                                   | `json` switches to structured one-line logs with timestamps, correlation ids, and redaction   |
| `OTEL_EXPORTER_OTLP_ENDPOINT`      | unset                                                    | Opt-in OTLP/HTTP JSON telemetry export; unset means no telemetry leaves the process           |
| `OTEL_EXPORTER_OTLP_HEADERS`       | unset                                                    | Comma-separated `key=value` headers sent to the OTLP collector (for example auth)             |
| `OTEL_SERVICE_NAME`                | `libre-webui`                                            | `service.name` resource attribute on exported telemetry                                       |
| `WEBUI_HOST`                       | loopback; `0.0.0.0` in Docker                            | HTTP listen address                                                                           |
| `OPEN_BROWSER`                     | `true` when serving the frontend                         | Set `false` to suppress automatic browser launch                                              |
| `FULL_DOCUMENT_CONTEXT_MAX_TOKENS` | `32000`                                                  | Token guard for the per-chat full-document context mode (1000-2000000)                        |
| `GALLERY_RETENTION_DAYS`           | unset (keep forever)                                     | Delete gallery media older than this many days via the scheduler sweep                        |
| `RECOVERY_DRILL_INTERVAL_HOURS`    | unset (drills off)                                       | Run a verified recovery drill automatically every N hours (solo profile)                      |
| `RECOVERY_DRILL_HISTORY`           | `60`                                                     | Retained recovery-drill history entries                                                       |

`CORS_ORIGIN` entries match serialized browser origins: scheme, hostname, and
optional port, without a path, credentials, query, or fragment. Requests must
carry one canonical origin; malformed values and lists of origins are rejected
even with `CORS_ORIGIN=*`. Clients that omit `Origin` remain allowed. The opaque
origin `null` requires an explicit `null` entry or `*`.

In Docker (`DOCKER_ENV=true`) and non-production modes, exact `localhost` and
literal IPv4 addresses in `127.0.0.0/8`, `10.0.0.0/8`, `172.16.0.0/12`,
`192.168.0.0/16`, and `100.64.0.0/10` are also accepted for HTTP(S) origins.
Hostnames merely beginning with those strings, such as
`localhost.attacker.example`, are not local addresses. IPv6 origins require an
explicit entry or `*`; they are not automatically included in the network
exception. Native production deployments use only the explicit origin list or
wildcard. CORS decides who may read responses; it does not replace
authentication. The session cookie is offered only to the server's own origin
and to origins named exactly in `CORS_ORIGIN` or `BASE_URL`, never to `*`, a
network range or `null`.

Source launches anchor relative `DATA_DIR`, `PLUGINS_DIR`, and
`PLATFORM_PREFLIGHT_TMP_DIR` values at the backend directory, independent of
the shell's working directory. With `DATA_DIR` unset—or with the fresh source
example `DATA_DIR=./data`—root and backend workspace commands therefore use
`backend/data`. For compatibility, an existing source configuration containing
`DATA_DIR=./backend/data` continues to select `backend/backend/data`; change it
only as part of a deliberate, stopped backup and migration. An unset source
profile also keeps using `backend/backend/data` when it is the only existing
durable store. If both locations contain state and no path is selected, startup
fails closed instead of guessing, copying, or merging.

The `npx`, global npm, and interactive Homebrew launcher instead preserve data
under `~/.libre-webui`. An explicit relative `DATA_DIR` supplied to that
launcher resolves from the caller's working directory and is converted to an
absolute path before the backend starts. An explicitly configured relative
`PLUGINS_DIR` follows the same caller-relative rule; when it is unset, writable
plugins remain under `$DATA_DIR/plugins`. Inspection scratch defaults to a
user-writable cache outside the data directory: `~/Library/Caches/libre-webui`
on macOS, `%LOCALAPPDATA%\libre-webui` on Windows, or
`${XDG_CACHE_HOME:-~/.cache}/libre-webui` on other systems. The Homebrew service
pins the same home data directory and uses Homebrew `var/libre-webui/preflight`
for scratch. Set `PLATFORM_PREFLIGHT_TMP_DIR` explicitly when that cache cannot
hold the database plus its WAL. The supplied Docker and Helm deployments use
absolute `/app/backend/data` and `/app/backend/temp/preflight` paths backed by
separate mounts.

## Platform Foundation

The default `solo` profile uses SQLite, local encrypted blobs, encrypted
embedded vectors, local coordination, and an embedded durable worker. The
`team` profile uses PostgreSQL, private S3-compatible blobs, PGVector, Redis,
and an external worker. Team configuration is fail-closed: all shared
dependencies must be selected together.

| Variable                             | Default                                | Purpose                                                                                                                    |
| ------------------------------------ | -------------------------------------- | -------------------------------------------------------------------------------------------------------------------------- |
| `LIBRE_PLATFORM_MODE`                | `solo`                                 | Select the coherent `solo` or `team` profile                                                                               |
| `DATABASE_BACKEND`                   | `sqlite`                               | Select `sqlite` or `postgres`                                                                                              |
| `DATABASE_URL`                       | unset                                  | PostgreSQL connection URL, required with `postgres`                                                                        |
| `DATABASE_SSL_MODE`                  | `verify-full`                          | PostgreSQL TLS policy: `disable`, `require`, or hostname-verifying `verify-full`                                           |
| `POSTGRES_MIGRATION_MODE`            | `apply`                                | Use `apply`, `validate`, or `rolling-31` for the limited team handoff below                                                |
| `POSTGRES_POOL_MAX`                  | `10`                                   | Maximum PostgreSQL connections per application or worker process (1-100)                                                   |
| `POSTGRES_CONNECT_TIMEOUT_MS`        | `5000`                                 | PostgreSQL connection timeout (1-60000 ms)                                                                                 |
| `POSTGRES_IDLE_TIMEOUT_MS`           | `30000`                                | PostgreSQL idle connection timeout (1-600000 ms)                                                                           |
| `POSTGRES_STATEMENT_TIMEOUT_MS`      | `30000`                                | PostgreSQL statement timeout (1-600000 ms)                                                                                 |
| `POSTGRES_MIGRATION_LOCK_TIMEOUT_MS` | `60000`                                | Time to wait for the migration-leader lock (1-600000 ms)                                                                   |
| `BLOB_STORE_BACKEND`                 | `local`                                | Select encrypted `local` storage or private `s3`                                                                           |
| `VECTOR_STORE_BACKEND`               | `embedded` with SQLite                 | Select encrypted `embedded` vectors or `pgvector`                                                                          |
| `COORDINATION_BACKEND`               | `local` in solo; `redis` in team       | Select process-local or Redis coordination                                                                                 |
| `REDIS_URL`                          | unset                                  | `redis:` or `rediss:` URL, required with Redis coordination                                                                |
| `REDIS_KEY_PREFIX`                   | `libre`                                | 1-64 character namespace for Libre coordination keys                                                                       |
| `REDIS_CONNECT_TIMEOUT_MS`           | `5000`                                 | Initial Redis connection timeout, capped at 60 seconds                                                                     |
| `JOB_WORKER_MODE`                    | `embedded` in solo; `external` in team | Run handlers in the app or in the standalone shared worker                                                                 |
| `RESOURCE_LEASE_TTL_MS`              | `30000`                                | Coordination lease TTL for durable-job resource ownership (5000-300000; startup fails outside the range)                   |
| `JOB_WORKER_CONCURRENCY`             | `4`                                    | Durable jobs one worker may run at the same time (1-32)                                                                    |
| `CHAT_STREAM_EVENT_RETENTION_HOURS`  | `24`                                   | Hours chat stream chunk events stay before the hourly sweep removes them                                                   |
| `PLATFORM_EVENT_RETENTION_DAYS`      | `30`                                   | Days any durable event stays before the hourly sweep removes it                                                            |
| `PLATFORM_JOB_RETENTION_DAYS`        | `30`                                   | Days finished non-lifecycle jobs stay before the hourly sweep removes them                                                 |
| `LIBRE_SKIP_STARTUP_INTEGRITY_SCAN`  | unset                                  | `1` skips the deep legacy-ciphertext scan on the next start (escape hatch; scan is otherwise cached per schema generation) |
| `STORAGE_ENCRYPTION_KEYS`            | unset                                  | Secret JSON key map; currently must include `legacy` matching `ENCRYPTION_KEY`                                             |
| `STORAGE_ENCRYPTION_ACTIVE_KEY_ID`   | unset                                  | Key ID used for new local blob and embedded-vector writes                                                                  |
| `BLOB_QUOTA_BYTES_PER_USER`          | `10737418240`                          | Durable maximum plaintext blob bytes per owner (positive safe integer)                                                     |
| `BLOB_QUOTA_RESERVATION_TTL_MS`      | `3600000`                              | Lifetime of an abandoned streaming quota reservation (at least 60000 ms)                                                   |
| `S3_BUCKET`                          | unset                                  | Private S3-compatible bucket, required with `s3`                                                                           |
| `S3_REGION`                          | unset                                  | S3 region, required with `s3`                                                                                              |
| `S3_ENDPOINT`                        | provider default                       | Optional absolute HTTP(S) endpoint for MinIO or another compatible service                                                 |
| `S3_ACCESS_KEY_ID`                   | SDK credential chain                   | Optional explicit S3 access key                                                                                            |
| `S3_SECRET_ACCESS_KEY`               | SDK credential chain                   | Required when an explicit access key is set                                                                                |
| `S3_SESSION_TOKEN`                   | unset                                  | Optional token accompanying explicit S3 credentials                                                                        |
| `S3_FORCE_PATH_STYLE`                | `false`                                | Set `true` for services that require path-style addressing                                                                 |
| `S3_BLOB_PREFIX`                     | `libre/blobs`                          | Opaque bucket-key prefix owned by Libre                                                                                    |

When the versioned storage key map is absent, storage adapters use the existing
`ENCRYPTION_KEY` as key ID `legacy`; when it is also absent, they read the
existing `${DATA_DIR}/.encryption_key` without generating or modifying it.
Explicit configuration and the persistent file must agree. If a versioned map
is introduced while a legacy key exists, retain that key under the exact ID
`legacy` until all objects and vectors have been rewritten or rewrapped and
verified. Conflicts, unsafe file permissions, symlinks, and missing configured
keys fail closed.

Redis is coordination, not canonical persistence. Selecting it alone does not
make SQLite, local files, or any other process-owned state safe across replicas.
In team mode, HTTP rate limits, chat/WebSocket connections, STT/TTS/audio
provider work, archive imports, and Work terminal sessions use Redis-backed
shared admission. Capacities apply across all replicas rather than once per
process. Admission and renewable-permit failures return `503` or abort the
in-flight operation; Libre never falls back to an independent local counter.
See [Platform Foundation](./45-PLATFORM_FOUNDATION.md).

The bundled team Compose profile and Helm chart forward every team platform
selector and tuning value above to both the application and external worker.
In the Helm chart, non-secret selectors live under `env`; set `secrets.redisUrl`,
`secrets.databaseUrl`, and `secrets.storageEncryptionKeys` for connection or
key material. PostgreSQL pool limits are per process: budget the database for
at least `(replicaCount + worker.replicaCount) * POSTGRES_POOL_MAX` connections,
plus operator and migration headroom. Keep `DATABASE_SSL_MODE=verify-full` for
managed or remote PostgreSQL. The bundled team Compose profile alone selects
`disable` because its database listener is isolated on the private project
network. Team Helm also requires one stable `secrets.jwtSecret` and mounts the
same Secret key into every application and worker pod; an omitted JWT secret
would otherwise generate process-local signing material. S3 receives opaque
keys and ciphertext; bucket URLs and provider URLs are not stored in
application metadata.

Integrated solo and team archives preserve the PostgreSQL pool and timeout
settings, Redis connection timeout, both blob-quota settings, platform
selectors, and S3 addressing settings in their signed and encrypted protected
configuration. A clean restore can therefore publish the operational values
needed to recreate the matching deployment without placing them in plaintext
archive metadata.

The bundled team Compose and Helm application/external-worker pairs receive the same resolved
`OLLAMA_BASE_URL`, `OLLAMA_TIMEOUT`, `OLLAMA_LONG_OPERATION_TIMEOUT`, and
`OLLAMA_MAX_CONTEXT`. Provider calls for document embeddings, durable chats,
and Work runs execute in the worker, so these values must not diverge between
processes. Both server entrypoints parse the three numeric values as complete
base-10 positive integers before creating local state or connecting to shared
state. Partial values such as `300000ms`, exponent/hex notation, out-of-range
values, and a long-operation timeout below the standard timeout fail startup.

Helm restricts `TRUST_PROXY` to an exact integer hop count from `0` through
`16` and forwards it only to HTTP application pods. Keep the default `0` for
direct traffic. Set the exact fixed count for an ingress/load-balancer chain;
never use the runtime's unbounded `true` form. A wrong count either groups
clients under a proxy address for shared rate limits or trusts an address a
client can supply.

### Team upgrades

The normal image update from 0.46.3 uses the default
`POSTGRES_MIGRATION_MODE=apply`. No manual migration or new setting is
required. On PostgreSQL schema 30, the new application or worker validates the
source, adds the session columns, verifies schema 31 and updates the migration
record in one transaction. If a busy table blocks the change for 250 ms, the
transaction rolls back and startup retries within the migration lock timeout.
A failed attempt leaves a healthy schema 30 intact.

An image cannot serve traffic while every application replica or the gateway
is stopped. Compose can replace all replicas together. Helm uses `Recreate`.
SQLite remains single-process. Keep a verified backup and restore it to clean
targets with the matching binary for rollback.

For continuous service during **PostgreSQL 30 to 31**, keep the gateway and
the old application serving until the replacement is ready. The default
`apply` mode works for a healthy 0.46.3 source. A deployment that must reject
any other starting version can select `POSTGRES_MIGRATION_MODE=rolling-31`
for the private replacement. That optional mode accepts only a healthy schema
30 or 31, and returns a lock timeout immediately for the updater to retry.

1. Verify recovery data, available memory and connection capacity for the
   extra processes. Check the existing gateway, workers, app and backing
   services. Preserve the origin, signing secret, keyring and shared storage.
   Drain active jobs and Work runs.
2. Keep the existing app running and serving requests. Start the new app
   privately, outside the live upstream pool. Wait for startup to verify the
   ledger and schema fingerprint and finish the session migration.
3. Start the new worker and verify its poll loop and the new application's
   `/health/ready`. Switch the entire gateway to the new app. Retain the prior
   hashed assets briefly for open tabs. Drain old connections and jobs before
   retiring the old processes. Check every replacement before removing the
   staging capacity.
4. After the database commits, **recover forward**. The still-running old
   binary can serve existing queries, but its exact schema probe fails and it
   cannot restart. An orchestrator that removes it on that probe needs a
   different deployment strategy. Never send new cookie sessions back to
   the old version. Use the standard stopped procedure for other migrations.

An active team application requires `worker.replicaCount >= 1`; Helm rejects a
live app with no durable worker instead of waiting for readiness to fail. Set
both application and worker counts to zero for a full suspension. App zero with
a positive worker count is a deliberate worker-only drain or recovery mode and
continues consuming queued jobs without serving web traffic.

## Private Backup Helper

These variables configure `deploy/private/libre-webui-backup` and are read by
the maintenance script, not the application process:

| Variable                            | Default                                           | Purpose                                              |
| ----------------------------------- | ------------------------------------------------- | ---------------------------------------------------- |
| `LIBRE_WEBUI_STACK_DIR`             | `/opt/libre-webui`                                | Directory containing the private Compose file        |
| `LIBRE_WEBUI_BACKUP_DIR`            | `/var/backups/libre-webui`                        | Protected directory for backup sets and lock file    |
| `LIBRE_WEBUI_BACKUP_RETENTION_DAYS` | `14`                                              | Age after which completed backup sets are removed    |
| `LIBRE_WEBUI_CONTAINER_NAME`        | `libre-webui`                                     | Deployed application container to inspect            |
| `LIBRE_WEBUI_BACKUP_KEY_DIR`        | `/etc/libre-webui/backup-keys`                    | Private archive-encryption and signing key directory |
| `LIBRE_WEBUI_RESTORE_IMAGE`         | required for restore                              | Reviewed immutable Libre image ID or digest          |
| `LIBRE_WEBUI_RESTORE_CONFIG_DIR`    | per-volume path below `/etc/libre-webui/restored` | New directory for recovered configuration            |

The systemd unit loads backup overrides from the optional root-owned file
`/etc/libre-webui/backup.env`. Set it to mode `0600`. Stack directory,
retention, container name, and backup-key directory can be set there directly.
The unit's filesystem sandbox permits writes only below the default backup
directory. A custom `LIBRE_WEBUI_BACKUP_DIR` additionally requires that exact,
pre-created directory in a `ReadWritePaths=` service drop-in; see
[Private Remote Deployment](./36-PRIVATE_REMOTE_DEPLOYMENT.md#backups-and-recovery).

## Authentication and Security

| Variable                               | Default                           | Purpose                                                       |
| -------------------------------------- | --------------------------------- | ------------------------------------------------------------- |
| `ENABLE_SIGNUP`                        | `false`                           | Allow registration after the first local administrator        |
| `JWT_SECRET`                           | generated, kept in data directory | Signs sessions; at least 32 characters; required in team mode |
| `JWT_EXPIRES_IN`                       | `7d`                              | Absolute session lifetime; at most `90d`                      |
| `SESSION_IDLE_TIMEOUT`                 | `3d`                              | Idle limit of a session; at least `5m`, or `off`              |
| `SESSION_BINDING`                      | `preferred`                       | Tie browser sessions to a key: `preferred`, `required`, `off` |
| `SESSION_BEARER_MODE`                  | `on`                              | `off` refuses session tokens in the `Authorization` header    |
| `IDENTITY_CONFIRMATION_MODE`           | unset (admin setting, `required`) | Pin identity confirmation to `required` or `off`              |
| `IDENTITY_CONFIRMATION_WINDOW_SECONDS` | unset (admin setting, `300`)      | Pin how long a confirmation counts, 60 to 3600 seconds        |
| `API_TOKEN_DEFAULT_TTL_DAYS`           | `90`                              | Lifetime of an API key created without one                    |
| `API_TOKEN_MAX_TTL_DAYS`               | `365`                             | Longest lifetime an API key may be given                      |
| `ENCRYPTION_KEY`                       | auto-generated                    | 64-character hex key for encrypted values                     |
| `DEBUG_ENCRYPTION`                     | unset                             | Logs encryption debug output when set                         |
| `TURNSTILE_SITE_KEY`                   | unset                             | Cloudflare Turnstile site key for login and signup            |
| `TURNSTILE_SECRET_KEY`                 | unset                             | Cloudflare Turnstile secret key for backend verification      |
| `TURNSTILE_EXPECTED_HOSTNAME`          | hostname from `BASE_URL`          | Required hostname in Cloudflare's verification response       |
| `MFA_REQUIRED_MODE`                    | unset (admin toggle, `optional`)  | Pin the two-factor policy to `optional` or `required`         |
| `WEBAUTHN_RP_ID`                       | request hostname                  | Fixed relying-party id for passkeys behind many hostnames     |
| `VAPID_PUBLIC_KEY`                     | generated and stored encrypted    | Pin the Web Push VAPID public key (base64url P-256 point)     |
| `VAPID_PRIVATE_KEY`                    | generated and stored encrypted    | Pin the Web Push VAPID private key (base64url scalar)         |
| `VAPID_SUBJECT`                        | `mailto:admin@localhost`          | Contact claim inside signed Web Push authorizations           |

Turnstile is enabled only when both Turnstile keys are present.

`ENABLE_SIGNUP=false` still permits the first local administrator on an empty
database, then blocks additional local and OAuth accounts. Protect a remotely
reachable bootstrap route with an outer identity boundary before first start.

Every session is a record on the server, so signing out or revoking a
session from Settings → Sessions takes effect immediately on every replica
and closes live WebSocket connections. In a browser the session is an
`HttpOnly` cookie honoured only for the server's own pages; native clients
send a session token in the `Authorization` header unless
`SESSION_BEARER_MODE=off`. A session ends at its idle limit or its absolute
deadline, whichever comes first. `SESSION_IDLE_TIMEOUT`, `SESSION_BINDING`,
`SESSION_BEARER_MODE` and the API key lifetimes stop the server at start-up
when they cannot be read; an unreadable `JWT_EXPIRES_IN` falls back to `7d`
and a longer value than `90d` is shortened to `90d`. See
[Authentication & Security](./12-AUTHENTICATION.md#sessions) for the details.
Security audit retention is configurable:

| Variable               | Default | Purpose                                             |
| ---------------------- | ------- | --------------------------------------------------- |
| `AUDIT_RETENTION_DAYS` | `180`   | Days to retain rows in the security audit event log |

### Generic OIDC single sign-on

Any OpenID Connect provider with a discovery document can be used for login.
The flow uses PKCE (S256), CSRF state, and a nonce verified inside the
signature-checked ID token. Identities are linked on the stable `sub` claim.

| Variable                     | Default                          | Purpose                                                                                |
| ---------------------------- | -------------------------------- | -------------------------------------------------------------------------------------- |
| `OIDC_ISSUER_URL`            | unset                            | Issuer base URL; discovery is fetched from `<issuer>/.well-known/openid-configuration` |
| `OIDC_CLIENT_ID`             | unset                            | OAuth client id registered with the provider                                           |
| `OIDC_CLIENT_SECRET`         | unset                            | OAuth client secret                                                                    |
| `OIDC_DISPLAY_NAME`          | `Single Sign-On`                 | Label shown on the login button                                                        |
| `OIDC_SCOPES`                | `openid profile email`           | Requested scopes                                                                       |
| `OIDC_CALLBACK_URL`          | `BASE_URL` + OIDC callback route | Redirect URI registered with the provider                                              |
| `OIDC_ALLOWED_EMAIL_DOMAINS` | unset                            | Comma list; when set, a verified email in one of these domains is required             |
| `OIDC_GROUP_CLAIM`           | `groups`                         | ID-token claim holding group names                                                     |
| `OIDC_ADMIN_GROUPS`          | unset                            | Comma list; when set, the admin role follows claim membership on every login           |
| `OIDC_SYNC_GROUPS`           | `false`                          | `true` reconciles Libre group memberships with the group claim on every login          |

OIDC is enabled only when the issuer URL, client id, and client secret are all
present. An email already used by an unlinked local account is rejected rather
than silently merged, and account creation still honors `ENABLE_SIGNUP`.

Chat WebSocket admission can be tuned without weakening authentication:

| Variable                                  | Default | Purpose                                                 |
| ----------------------------------------- | ------- | ------------------------------------------------------- |
| `CHAT_WS_MAX_PAYLOAD_BYTES`               | 10 MiB  | Maximum accepted WebSocket message size                 |
| `CHAT_WS_MAX_MESSAGES_PER_MINUTE`         | `120`   | Per-connection WebSocket message ceiling                |
| `CHAT_WS_MAX_ACTIVE_GENERATIONS_PER_USER` | `4`     | Provider generations allowed per account                |
| `CHAT_WS_MAX_CONNECTIONS_PER_USER`        | `5`     | Concurrent authenticated sockets per account            |
| `WEBSOCKET_TICKET_TTL_MS`                 | `30000` | One-use Chat/Work ticket lifetime; capped at 60 seconds |

The browser exchanges its session for an opaque ticket and
puts only that short-lived value in the WebSocket upgrade URL. Tickets are
single use, protocol-bound, session-bounded, and stored only as hashes. This
keeps durable session tokens out of reverse-proxy request-target logs.
A browser upgrade with an `Origin` header must come from the host the request
was addressed to, or from an origin named in `CORS_ORIGIN` or `BASE_URL`. With
neither configured, only the server's own host is accepted. Development mode
also accepts local and private-network origins.
Originless upgrades remain supported intentionally for Electron and
non-browser clients, where browsers' Origin control is unavailable; they still
need a valid one-use ticket and receive the same current account, Work-access,
and task checks. Treat the ticket as the authentication boundary and restrict
non-browser access with the deployment's normal TLS, firewall, and reverse
proxy controls.

## OAuth

| Variable                    | Purpose                            |
| --------------------------- | ---------------------------------- |
| `GITHUB_CLIENT_ID`          | GitHub OAuth client ID             |
| `GITHUB_CLIENT_SECRET`      | GitHub OAuth client secret         |
| `GITHUB_CALLBACK_URL`       | GitHub callback URL override       |
| `HUGGINGFACE_CLIENT_ID`     | Hugging Face OAuth client ID       |
| `HUGGINGFACE_CLIENT_SECRET` | Hugging Face OAuth client secret   |
| `HUGGINGFACE_CALLBACK_URL`  | Hugging Face callback URL override |

If callback URLs are not set, Libre WebUI builds defaults from `BASE_URL`.

## Ollama

| Variable                        | Default                  | Purpose                                                                           |
| ------------------------------- | ------------------------ | --------------------------------------------------------------------------------- |
| `OLLAMA_BASE_URL`               | `http://localhost:11434` | Ollama API base URL                                                               |
| `DEFAULT_MODEL`                 | _(empty)_                | Model new accounts start on until they pick one (`--model` on the CLI)            |
| `OLLAMA_TIMEOUT`                | `300000`                 | Standard Ollama request timeout (1,000-3,600,000 ms)                              |
| `OLLAMA_LONG_OPERATION_TIMEOUT` | `900000`                 | Long operation timeout (1,000-3,600,000 ms and not shorter than `OLLAMA_TIMEOUT`) |
| `OLLAMA_MAX_CONTEXT`            | `32768`                  | Maximum model context adopted automatically (128-2,097,152 tokens)                |

## Web Search

| Variable      | Default | Purpose                                                                                             |
| ------------- | ------- | --------------------------------------------------------------------------------------------------- |
| `SEARXNG_URL` | unset   | Default SearXNG endpoint for the web-search setting; an admin still enables it in Settings > Search |

## Email Notifications

These variables seed the outgoing mail server that administrators manage under
**Settings > User Management > Access & policies > Email notifications**. A
value saved there takes precedence over the variable; clearing the field in
the UI restores the variable. Email stays off until an administrator turns
the switch on, and each user still opts in per notification kind under
**Settings > Notifications**.

| Variable                       | Default                    | Purpose                                                                                      |
| ------------------------------ | -------------------------- | -------------------------------------------------------------------------------------------- |
| `SMTP_HOST`                    | unset                      | Mail server host name                                                                        |
| `SMTP_PORT`                    | `587`, or `465` with `tls` | Mail server port                                                                             |
| `SMTP_SECURITY`                | `starttls`                 | `starttls` (upgrade a plain connection), `tls` (implicit TLS), or `none` (trusted network)   |
| `SMTP_USER`                    | unset                      | Authentication user; leave unset for a relay that accepts mail without signing in            |
| `SMTP_PASSWORD`                | unset                      | Authentication password; a password saved in the UI is stored encrypted and takes precedence |
| `SMTP_FROM`                    | unset                      | Sender, for example `Libre WebUI <notifications@example.com>`                                |
| `SMTP_TLS_REJECT_UNAUTHORIZED` | `true`                     | Set to `false` only for a relay with a self-signed certificate                               |
| `BASE_URL`                     | unset                      | Public URL of the instance, used for the links inside messages                               |

## Strands Engine

| Variable               | Default                    | Purpose                                                                                                         |
| ---------------------- | -------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `LIBRE_STRANDS_ACCESS` | unset (admin setting, off) | Pin who can use the embedded Strands engine: `disabled`, `admins`, or `all-users`. Any other value locks it off |

## Work Runtime

These variables configure Work execution on the machine or Kubernetes cluster
running the Libre WebUI backend. Docker is the default runtime; the Helm chart
selects Kubernetes when `work.enabled=true`.

| Variable                              | Default                                                                                       | Purpose                                                                                                                                       |
| ------------------------------------- | --------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| `WORK_RUNTIME_IMAGE`                  | `node:22.22-bookworm@sha256:2d178f2785b96dfbf62a416ca2e40f50e30150b4ff3320d706f0d96e90600eb3` | Pinned image used for Work sandboxes                                                                                                          |
| `WORK_DOCKER_COMMAND`                 | `docker`                                                                                      | Docker-backend CLI executable available to the process                                                                                        |
| `WORK_COMMAND_TIMEOUT_MS`             | `120000`                                                                                      | Default timeout; a tool can request up to `600000` ms                                                                                         |
| `WORK_MAX_OUTPUT_CHARS`               | `50000`                                                                                       | Captured stdout/stderr limit, applied to each stream                                                                                          |
| `WORK_MAX_AGENT_ROUNDS`               | `48`                                                                                          | Provider-agnostic model/tool round budget for one run                                                                                         |
| `WORK_STATUS_BLURB_MODEL`             | `1`                                                                                           | Set `0` to skip the one model request that writes an agent's sidebar status line after a run                                                  |
| `WORK_MEMORY_LIMIT`                   | `2g`                                                                                          | Memory limit passed to each Work container                                                                                                    |
| `WORK_CPU_LIMIT`                      | `2`                                                                                           | CPU limit passed to each Work container                                                                                                       |
| `WORK_PIDS_LIMIT`                     | `256`                                                                                         | Process limit passed to each Work container                                                                                                   |
| `WORK_PREVIEW_PORT`                   | `4173`                                                                                        | Port a preview server must use inside the task container                                                                                      |
| `WORK_PREVIEW_BIND`                   | `127.0.0.1`                                                                                   | Host interface a task preview port is published on; native Docker Engine Compose deployments must use a reachable non-public bridge interface |
| `WORK_DOCKER_PUBLISHED_HOST`          | app default: same as `WORK_PREVIEW_BIND`; Compose default: `host.docker.internal`             | Backend-facing host/IP for Docker-published preview, screen, and audio ports                                                                  |
| `WORK_COMPUTER_SCREEN_PORT`           | `6080`                                                                                        | Container port of the Work Computer screen bridge (websockify) in GUI-enabled sandboxes                                                       |
| `WORK_COMPUTER_AUDIO_PORT`            | `6081`                                                                                        | Container port of the Work Computer audio bridge (websockify → PulseAudio monitor) in GUI-enabled sandboxes                                   |
| `WORK_MAX_ACTIVE_RUNTIMES_GLOBAL`     | `3`                                                                                           | Concurrent runtime-backed tasks for the whole instance                                                                                        |
| `WORK_MAX_ACTIVE_RUNTIMES_PER_USER`   | `2`                                                                                           | Concurrent runtime-backed tasks for one user                                                                                                  |
| `WORK_MAX_TASKS_GLOBAL`               | `5000`                                                                                        | Maximum persisted Work tasks for the whole instance                                                                                           |
| `WORK_MAX_TASKS_PER_USER`             | `1000`                                                                                        | Maximum persisted Work tasks for one account                                                                                                  |
| `WORK_NETWORK_NAME`                   | `libre-webui-work`                                                                            | Managed sandbox bridge network for networked tasks                                                                                            |
| `WORK_RUN_LEASE_WAIT_MS`              | `60000`                                                                                       | How long a run waits for the task's shared runtime lease before reporting a replica conflict (team mode)                                      |
| `WORK_RUNTIME_DNS`                    | unset                                                                                         | Comma-separated resolver IPs forced onto networked tasks                                                                                      |
| `WORK_DOCKER_SOCKET`                  | `DOCKER_HOST` if `unix://` or `tcp://`, else `/var/run/docker.sock`                           | Docker Engine endpoint for terminals and diagnostics                                                                                          |
| `WORK_TERMINAL_MAX_SESSIONS_PER_TASK` | `2`                                                                                           | Simultaneous browser terminals attached to one task                                                                                           |
| `WORK_TERMINAL_IDLE_TIMEOUT_MS`       | `900000`                                                                                      | Idle timeout before a terminal session is closed                                                                                              |
| `WORK_RUNTIME_IDLE_TIMEOUT_MS`        | `1800000` (30 min)                                                                            | Stop a sandbox after this much inactivity (previews too)                                                                                      |
| `WORK_HOST_WORKSPACES_ENABLED`        | `false`                                                                                       | Allow a task to use a host folder instead of a volume                                                                                         |
| `WORK_HOST_WORKSPACE_ROOTS`           | the server user's home directory                                                              | `:`-separated roots a host workspace must live inside                                                                                         |
| `WORK_RUNTIME_BACKEND`                | `docker`                                                                                      | Sandbox backend: `docker` or `kubernetes`                                                                                                     |
| `WORK_K8S_NAMESPACE`                  | `libre-webui-work`                                                                            | Namespace holding Kubernetes sandbox Pods and PVCs                                                                                            |
| `WORK_K8S_STORAGE_CLASS`              | cluster default                                                                               | StorageClass for workspace PVCs                                                                                                               |
| `WORK_K8S_WORKSPACE_SIZE`             | `5Gi`                                                                                         | Per-task workspace PVC size (a real disk quota)                                                                                               |
| `WORK_K8S_POD_READY_TIMEOUT_MS`       | `900000`                                                                                      | Wait for a sandbox Pod to reach Running (covers pulls)                                                                                        |
| `WORK_K8S_POD_GONE_TIMEOUT_MS`        | `60000`                                                                                       | Wait for a deleted sandbox Pod to disappear                                                                                                   |
| `AGENT_CLI_MODELS_ENABLED`            | unset (admin toggle, off)                                                                     | Pin direct Agent CLI models on/off; unset defers to the separate Agent CLI models toggle                                                      |
| `WORK_AGENT_TOOLCHAIN_VOLUME`         | `libre-webui-work-agents`                                                                     | Docker volume holding agent CLIs for Work (mounted read-only in sandboxes); empty or `off` turns agent CLIs in Work off                       |
| `WORK_AGENT_RUN_TIMEOUT_MS`           | `3600000` (60 min)                                                                            | Longest one agent CLI turn in Work may run before it is stopped                                                                               |
| `LIBRE_WORK_AGENTS_ACCESS`            | unset (admin setting, off)                                                                    | Pin who can use agent CLIs in Work: `disabled`, `admins`, or `all-users`. Any other value locks it off                                        |
| `TOOLS_ACCESS_MODE`                   | unset (admin toggle, admins-only)                                                             | Pin chat tools to `admins` or `all-users` and lock the admin toggle in User Management                                                        |
| `STT_ACCESS_MODE`                     | unset (admin toggle, all-users)                                                               | Pin speech-to-text to `admins` or `all-users` and lock the admin toggle in User Management                                                    |
| `TTS_ACCESS_MODE`                     | unset (admin toggle, all-users)                                                               | Pin text-to-speech to `admins` or `all-users` and lock the admin toggle in User Management                                                    |
| `VOICE_MODE_ACCESS_MODE`              | unset (admin toggle, all-users)                                                               | Pin hands-free voice mode to `admins` or `all-users` and lock the admin toggle in User Management                                             |
| `DECISION_MODELS_ACCESS_MODE`         | unset (admin toggle, admins-only)                                                             | Pin decision models (Chat and `/api/decisions`) to `admins` or `all-users` and lock the admin toggle in User Management                       |
| `VOICE_CLONING_ACCESS_MODE`           | unset (admin toggle, all-users)                                                               | Pin voice cloning to `admins` or `all-users` and lock the admin toggle in User Management                                                     |
| `TOOLS_PRIVATE_NETWORK_ALLOWLIST`     | unset                                                                                         | Exact hostnames tool servers and webhook targets may resolve to private addresses (comma-separated); pinned                                   |
| `AGENT_CLI_TIMEOUT_MS`                | `600000`                                                                                      | Time an agent CLI may run before it is killed                                                                                                 |
| `CODEX_OAUTH_MODELS_ENABLED`          | `true`                                                                                        | Offer the Codex (ChatGPT) provider to admins                                                                                                  |
| `CODEX_HOME`                          | `~/.codex`                                                                                    | Where the Codex CLI sign-in (`auth.json`) is read from                                                                                        |

Agent CLI binaries and Codex OAuth credentials are node-local. They are
supported only in a solo process, where discovery and execution see the same
filesystem and environment. Team mode executes durable chat jobs in an
external worker, so it requires both `AGENT_CLI_MODELS_ENABLED=false` and
`CODEX_OAUTH_MODELS_ENABLED=false`; startup rejects any other value rather
than advertising a provider that may exist only on an application replica.
Use Ollama or a provider plugin whose credentials and routing are stored in
shared PostgreSQL or forwarded identically to every application and worker.

On the Docker backend, a host workspace bind-mounts a real directory at
`/workspace`, so the task can read and write those files directly instead of
working in its own Docker volume. Kubernetes rejects host-folder workspaces.
This is a deliberate reduction of the Docker sandbox: keep
`WORK_HOST_WORKSPACES_ENABLED` off unless you want it, and keep
`WORK_HOST_WORKSPACE_ROOTS` as narrow as possible. Requested paths are resolved
through symlinks before they are checked against the roots, and folders such as
`.ssh`, `.gnupg`, `.aws`, and `.config` are rejected outright.

Agent CLI models expose coding agents already installed on the server (`claude`,
`codex`) as selectable chat models, so a subscription agent can answer without an
API key. Only administrators see them, the CLI runs as the Libre WebUI server
user, and it inherits that user's agent credentials — treat it as equivalent to
granting shell access to those agents.

On Docker, networked Work tasks attach to the managed `WORK_NETWORK_NAME`
bridge, created with inter-container communication disabled so one sandbox
cannot reach another sandbox or the deployment's own containers.
`WORK_RUNTIME_DNS` is the supported Docker egress-policy hook: point it at a
filtering resolver to apply name-based allow/deny lists. Entries that are not
IPv4/IPv6 addresses are rejected and logged. DNS filtering does not constrain
direct-IP egress; add host firewall rules when a deployment requires that. The
Kubernetes backend instead uses the chart's default-deny NetworkPolicies and
`work.networkPolicy.blockedEgressCidrs` values.

On Docker, the interactive terminal and system diagnostics talk to the Docker
Engine API directly. They follow `WORK_DOCKER_SOCKET` when set, otherwise `DOCKER_HOST` —
either a `unix://` socket or a plain-HTTP `tcp://` endpoint such as a socket
proxy (see `docker-compose.socket-proxy.yml`) — otherwise
`/var/run/docker.sock`. A `DOCKER_HOST` this client cannot speak to (`ssh://`,
or `tcp://` with `DOCKER_TLS_VERIFY` set) reports the terminal and Docker
diagnostics as unavailable; the rest of Work continues to run through the
Docker CLI, which understands those endpoints on its own. On Kubernetes, the
terminal uses the Pod exec subresource and does not use a Docker endpoint.

Work reads these values when the backend starts. The preview port is internal to
the task container; Libre WebUI publishes it to a dynamically assigned loopback
port rather than exposing this value directly on every host interface.

Keep the runtime image pinned to a reviewed version or digest. Increasing
concurrency or resource limits raises the amount of runtime capacity one or
more autonomous runs can consume. `WORK_MAX_AGENT_ROUNDS` applies equally to
Ollama and plugin-backed runs; there is no lower plugin-only clamp. The
tool-call safety budget is `max(128, WORK_MAX_AGENT_ROUNDS × 8)`. When a run
uses its round budget, Work requests a final no-tools handoff from the model
and ends in the terminal `needs_input` state instead of returning a raw
round-limit error or claiming successful completion. A follow-up run continues
in the same durable workspace. Persisted tool output has a separate bound of
approximately 20,000 source characters plus a truncation marker.

These variables tune a Work runtime that is already reachable. Repository
single-instance Compose deployments enable it by default: the image ships the
Docker CLI and those Compose files mount the host Docker socket. Two
Compose-level variables control that wiring:

| Variable        | Default                | Purpose                                                         |
| --------------- | ---------------------- | --------------------------------------------------------------- |
| `DOCKER_GID`    | `0`                    | Group id of the host Docker socket, added to the container user |
| `DOCKER_SOCKET` | `/var/run/docker.sock` | Host path of the Docker socket to mount                         |

`DOCKER_GID` must be the socket's group **as seen inside a container**; a macOS
host reports a different value. The team Compose base mounts no socket and
keeps Docker-backed Work unavailable until
`docker-compose.team.work.yml` is added. That production overlay gives both
the application and worker the same internal filtered proxy endpoint, never a
socket mount or socket group. The proxy allows only the Docker API sections the
runtime uses, but container creation remains a Docker-host control credential;
use a dedicated or rootless Work daemon for a stronger boundary. The Helm chart
never mounts a node runtime socket. Enable its native Pod/PVC Work backend with
`work.enabled=true`.

The `solo` profile must remain at zero or one application replica because it
uses SQLite, local files, and process-local coordination. The Helm chart accepts
zero for a deliberate suspension and rejects larger solo replica counts or
solo autoscaling. A complete `team` profile may use multiple application
replicas and an external worker because PostgreSQL, S3, PGVector, and Redis own
the shared state. Work sandbox Pods scale independently in either profile; in
team mode the external worker receives the same Kubernetes runtime image,
StorageClass, and `work.env` limits as the application pods.

Repository Compose files also accept `WEBUI_BIND_ADDRESS` (default
`127.0.0.1`) and `WEBUI_PORT` (default `8080`). Keep the loopback default unless
a trusted LAN or host reverse proxy must reach the port.

## Provider Model Discovery

A provider's model catalog is rediscovered on its own when it is missing or
stale, so a reload reflects the models the provider currently serves. These
variables tune that cycle:

| Variable                                     | Default           | Purpose                                                                 |
| -------------------------------------------- | ----------------- | ----------------------------------------------------------------------- |
| `PLUGIN_MODEL_DISCOVERY_TTL_MS`              | `21600000` (6 h)  | Age at which a stored catalog is refreshed on the next plugin-list read |
| `PLUGIN_MODEL_DISCOVERY_RETRY_MS`            | `600000` (10 min) | Minimum gap between attempts, so a failing provider is not probed often |
| `PLUGIN_MODEL_DISCOVERY_REFRESH_DEADLINE_MS` | `3000`            | How long a plugin-list response waits for refreshes before answering    |

A refresh that outruns the deadline still completes and is served on the next
request. An explicit **Refresh models** always contacts the provider and
ignores the interval.

## Provider Plugin Keys

Provider plugins can use environment keys as deployment-wide defaults:

| Variable                   | Provider                                    |
| -------------------------- | ------------------------------------------- |
| `OPENAI_API_KEY`           | OpenAI and OpenAI TTS                       |
| `ANTHROPIC_API_KEY`        | Anthropic                                   |
| `GROQ_API_KEY`             | Groq                                        |
| `GEMINI_API_KEY`           | Google Gemini                               |
| `MISTRAL_API_KEY`          | Mistral                                     |
| `DEEPSEEK_API_KEY`         | DeepSeek                                    |
| `META_API_KEY`             | Meta (Muse models), and Muse Code in Work   |
| `MODAL_PROXY_TOKEN`        | Modal proxy token, and OpenCode in Work     |
| `BASETEN_API_KEY`          | Baseten API key, and OpenCode in Work       |
| `AWS_BEARER_TOKEN_BEDROCK` | Amazon Bedrock API key                      |
| `OPENROUTER_API_KEY`       | OpenRouter                                  |
| `KIMI_API_KEY`             | Kimi Code by Moonshot AI                    |
| `GITHUB_API_KEY`           | GitHub Models                               |
| `HUGGINGFACE_API_KEY`      | Hugging Face APIs where configured          |
| `ELEVENLABS_API_KEY`       | ElevenLabs TTS                              |
| `COMFYUI_API_KEY`          | ComfyUI deployments that require an API key |

Users can also store provider credentials in the UI when per-user keys are
preferred. Environment keys are used only with the routing and authentication
projection of an unshadowed bundled definition. Imported definitions, writable
definitions that reuse a bundled ID, and administrator-saved custom routes
require a credential stored by that account. Libre WebUI will not attach an
environment key to those routes or expose it through discovery and availability
checks. Trust comes from a compiled hash of each shipped manifest, so container
layouts where the legacy and bundled plugin directories share a path remain
supported without treating a modified manifest as bundled.

User-saved keys are bound to the effective provider definition, source,
authentication contract, and routing values. Model catalog updates keep them.
Users must save a key again after an administrator changes that destination. Pre-upgrade unbound keys are
accepted and bound on first use only for an exact shipped definition using its
bundled route.

For source launches, relative `PLUGINS_DIR` values resolve from the backend
directory. The packaged launcher instead converts an explicitly configured
relative value to a caller-absolute path before starting the backend. For
compatibility, Libre also reads the deterministic `backend/plugins` directory
and historical locations selected by previous configurations. Move those
definitions into `$DATA_DIR/plugins`; recovery reports legacy paths as external
state and blocks a volume-only snapshot while custom definitions remain there.
Plugin directories and JSON definitions must be physical regular entries—Libre
does not follow plugin symlinks.

## Frontend

| Variable             | Default                                 | Purpose                                              |
| -------------------- | --------------------------------------- | ---------------------------------------------------- |
| `VITE_API_BASE_URL`  | same-origin dev proxy or production API | Frontend API base URL                                |
| `VITE_WS_BASE_URL`   | inferred from API URL                   | Absolute `ws:`/`wss:` base for Chat and Work sockets |
| `VITE_APP_VERSION`   | package version injected by Vite config | Displayed app version                                |
| `VITE_DEMO_MODE`     | `false`                                 | Enables demo-mode mocks when `true`                  |
| `VITE_API_TIMEOUT`   | `300000`                                | Frontend API timeout in milliseconds                 |
| `VITE_BACKEND_URL`   | `http://localhost:3001`                 | Used by some auth helper components                  |
| `VITE_DEBUG_VERBOSE` | unset                                   | Enables verbose frontend debug logs in development   |
| `VITE_LOG_LEVEL`     | unset                                   | Overrides the frontend log level                     |
| `ELECTRON_BUILD`     | unset                                   | Enables Electron-specific Vite behavior when `true`  |

`VITE_WS_BASE_URL` overrides every WebSocket fallback for both Chat and the
Work terminal. It may include a reverse-proxy path prefix, but it must be an
absolute `ws:` or `wss:` URL without credentials, a query, or a fragment. When
it is unset, Electron `file:` clients use `ws://localhost:3001`; browser
clients derive their base from `VITE_API_BASE_URL`, then the browser origin.
Vite proxies the development origin to the backend on port 3001.

## Maintenance Scripts

| Variable                  | Purpose                                             |
| ------------------------- | --------------------------------------------------- |
| `CHANGELOG_AI`            | Set to `0` to disable AI-assisted changelog drafts  |
| `CHANGELOG_AI_MODEL`      | Ollama model for release/changelog generation       |
| `CHANGELOG_AI_TIMEOUT_MS` | Timeout for AI changelog generation in milliseconds |

Example:

```bash
CHANGELOG_AI_MODEL=glm-5.2:cloud npm run changelog
CHANGELOG_AI=0 npm run release:minor
```

## Production Example

```env
NODE_ENV=production
PORT=3001
SERVE_FRONTEND=true
DATA_DIR=/data/libre-webui
CORS_ORIGIN=https://librewebui.example
BASE_URL=https://librewebui.example

JWT_SECRET=replace-with-a-long-random-secret
ENCRYPTION_KEY=replace-with-64-hex-characters
ENABLE_SIGNUP=false

OLLAMA_BASE_URL=http://ollama:11434
OLLAMA_TIMEOUT=300000
OLLAMA_LONG_OPERATION_TIMEOUT=900000
OLLAMA_MAX_CONTEXT=32768

TURNSTILE_SITE_KEY=...
TURNSTILE_SECRET_KEY=...
TURNSTILE_EXPECTED_HOSTNAME=librewebui.example
```

## Related Docs

- [Authentication](./AUTHENTICATION)
- [Single Sign-On](./SINGLE_SIGN_ON)
- [Database Encryption](./DATABASE_ENCRYPTION)
- [Observability](./OBSERVABILITY)
- [Work: Isolated Workspaces](./WORKSPACES)
- [Docker](./DOCKER)
