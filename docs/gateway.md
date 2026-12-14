# HTTP gateway (POC)

`lazygate serve` runs lazygate as an MCP server over Streamable HTTP, so several people (or several
clients) can share one instance. Each MCP session gets its own active servers, child processes and
credentials. It is built for a locally hosted proof of concept: plain HTTP on `127.0.0.1`, personal access
tokens for identity, no OIDC. The plan beyond the POC is in
[design/http-gateway.md](design/http-gateway.md) (on the design branch).

## Quick start

```bash
# 1. Create an access token for yourself (shown once) — see README for source install
lazygate token create --user alice --groups eng --expires 90d

# 2. Start the gateway (binds to 127.0.0.1:8787)
lazygate serve

# 3. Point a client at it
claude mcp add --transport http lazygate http://127.0.0.1:8787/mcp \
  --header "Authorization: Bearer lzg_..."
```

Or in `.mcp.json` / Cursor's `mcp.json`:

```json
{
  "mcpServers": {
    "lazygate": {
      "type": "http",
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer ${LAZYGATE_TOKEN}",
        "X-Lazygate-Cred-jira-token": "${JIRA_API_TOKEN}"
      }
    }
  }
}
```

The gateway reads the same `~/.config/lazygate/servers.json` (or `--config`) as stdio mode.

## Identity

Requests must carry `Authorization: Bearer lzg_<id>_<secret>`.

```bash
lazygate token create --user alice --groups eng,sre [--expires 90d] [--label ci]
lazygate token list
lazygate token revoke <id>
```

Only a hash of each token is stored (`~/.config/lazygate/gateway/tokens.json`, mode 0600). Revoking takes
effect immediately on a running gateway. The `Authorization` header identifies you to lazygate and is
**never forwarded** to upstream servers. A session id only works for the user who created it.

## Web UI

Open `http://127.0.0.1:8787/ui` and paste a token. It is a single page served by the gateway (no build
step, no extra dependencies, strict CSP, nothing stored in cookies — the token lives in
`sessionStorage` and is sent as a bearer header).

| Tab | Who | What |
|---|---|---|
| Servers | everyone | Catalog of shared MCP servers (group-filtered; disabled entries hidden). **Install** / **Remove** into your profile; only installed servers appear in `discover_tools` / `activate_server`. **Connect** jumps to Credentials when needed. |
| Skills | everyone | Catalog of skills (disabled entries hidden). **Install** / **Remove** into your profile; only installed skills appear in `discover_skill` / `load_skill`. |
| Credentials | everyone | Save API keys (`auth.scope: "user"`) and **Connect** OAuth servers. Keys are encrypted; OAuth uses `/oauth/callback` on this gateway. A key sent in an `X-Lazygate-Cred-…` header still wins. |
| Activity | everyone (admins see all users) | Recent tool calls and admin mutations from the audit log |
| Manage servers | admin | Same catalog with **Enable** / **Disable** (soft-hide; config kept), **Delete**, **Add**, and **Configure** (basics, access, `${secret:…}` values). **Name** can be changed on save — installs, vault keys, OAuth token files, tool-index, and `server/*` secrets are migrated. Disabled entries stay visible here and cannot be activated. |
| Manage skills | admin | Same catalog with **Enable** / **Disable**, **Delete**, **Add**, and **Configure** (inline body under `managed-skills/`). **Name** can be changed on save — installs are updated and `managed-skills/<name>/` is moved when applicable. Disabled skills stay visible here and cannot be loaded. |
| Sessions | admin | Live sessions, plus **Index all tools** to pre-warm the shared discovery index (shared-scope servers only — never user-credential tool lists) |
| Tokens | admin | Create (optionally `admin`, groups, expiry, label) and revoke tokens. The new token is shown once. |
| All secrets | admin | Advanced: set or delete any shared secret path. Lists paths referenced by auth templates and highlights missing ones; values are never shown. Prefer the per-server Configure sheet for day-to-day secret setup. |

Primary nav is Servers / Skills / Credentials / Activity. Admins also get an **Admin** menu (Manage servers, Manage skills, Sessions, Tokens, All secrets). User tabs stay install-only; catalog CRUD lives only under Manage.

Create the first admin from the CLI: `lazygate token create --user you --admin`. The page can't revoke
the token you're signed in with.

Profiles (install lists) live in `gateway/profiles.json` (0600). New users start with nothing
installed — open the catalog and Install what you need. Group ACL still gates which catalog
entries you can see or install.

Stored user credentials live in `gateway/vault.json`, encrypted with AES-256-GCM and bound to the
user, server and field. Prefer setting `LAZYGATE_VAULT_KEY` (base64, 32 bytes) in the gateway
environment so the key is not stored beside the ciphertext — when that env var is set, lazygate
never writes `vault.key`. If the env var is unset, an existing `gateway/vault.key` (0600) is read
for compatibility, but **serve never creates a new `vault.key` on disk**. Without env or an
existing file, the process uses an ephemeral in-memory key (credentials encrypt for this run only
and will not decrypt after restart). Back `LAZYGATE_VAULT_KEY` (or a retained `vault.key`) up with
`vault.json`; without the key stored credentials are unreadable.

At startup lazygate loads a `.env` file from its package root (the checkout or install directory,
next to `package.json`) if one exists, so settings such as `LAZYGATE_VAULT_KEY` or
`LAZYGATE_GATEWAY_ALLOW_STDIO` can live there instead of the shell. Variables already set in the
environment win over the file. The working directory's `.env` is never read, so starting lazygate
inside a project cannot change gateway policy.

## Credentials

Each server says where its credentials come from, in `servers.json`:

```json
{
  "servers": {
    "jira": {
      "command": "jira-mcp",
      "inheritEnv": false,
      "auth": { "scope": "user", "env": { "JIRA_API_TOKEN": "${cred:token}" } }
    },
    "datadog": {
      "type": "http",
      "url": "https://mcp.datadoghq.com/v1/mcp",
      "auth": { "scope": "server", "headers": { "DD-API-KEY": "${secret:datadog/api_key}" } }
    },
    "wiki": {
      "command": "wiki-mcp",
      "auth": { "scope": "user", "fallback": "server", "env": { "WIKI_TOKEN": "${cred:token}" } },
      "groups": ["eng"]
    }
  }
}
```

| `auth.scope` | Credential | Where it comes from |
|---|---|---|
| `"user"` | the caller's own | request header `X-Lazygate-Cred-<server>-<field>` |
| `"server"` (default) | one for everybody | the gateway's secret store |
| `"user"` + `fallback: "server"` | the caller's, else the shared one | header, else secret `<server>/<field>` |

- `auth.env` (stdio servers) and `auth.headers` (HTTP servers) are templates. `${cred:field}` is a user
  credential, `${secret:path}` is a server secret.
- **User credentials** are either saved in the web UI or sent as headers, one per field: `X-Lazygate-Cred-jira-token: …` (a header overrides a saved value). The server
  name is matched against your configured servers, so hyphenated names (`request-mcp`) work. If one is
  missing, `activate_server` fails with the exact header to add, and `discover_tools` shows
  `⚠ needs credentials`.
- **Server secrets** live in `~/.config/lazygate/gateway/secrets.json` (0600) or in environment variables:

  ```bash
  printf '%s' "$KEY" | lazygate secret set datadog/api_key   # or LAZYGATE_SECRET_DATADOG_API_KEY=…
  lazygate secret list      # names only
  lazygate secret delete datadog/api_key
  ```

- **OAuth servers** (HTTP servers with `oauth` or that answer 401): with `auth.scope: "user"` each user's
  tokens are stored separately (`tokens/users/<user>/<server>.json`); otherwise the token is shared. The
  authorization flow still uses the loopback callback, so it works when the gateway runs on the machine of
  the person authorizing.

Rules the gateway enforces:

- A credential reaches only the server it is configured for, as that server's env var or header.
- A user can't override a server-scope credential by sending a header.
- Credential values are never re-expanded (a value that looks like `${HOME}` stays literal).
- Credential values are redacted from tool results, error messages and the audit log.
- Changing a credential starts a fresh process or HTTP session for that server; two users never share one.
- In `serve` mode, stdio children default to `inheritEnv: false`. `LAZYGATE_*` (vault key, secrets,
  allowlist, …) is always stripped from child env even when a server opts into full inherit.
- Set `LAZYGATE_STDIO_ALLOWLIST` (or `LAZYGATE_ALLOWED_COMMANDS`) to a comma-separated list of
  allowed `command` values; activation of any other stdio command fails. The web UI uses
  `LAZYGATE_ALLOWED_COMMANDS` the same way when creating or editing servers.
- Mark servers that need the caller's machine with `"local": true` — they are hidden from non-admin
  catalog users and cannot be installed or activated through the gateway.

## Access policy

`"groups": ["sre"]` on a server hides it from everyone outside those groups: it is missing from
`discover_tools` and `activate_server` answers "Unknown server". Groups come from the token
(`token create --groups`). No `groups` means everyone. `"local": true` likewise hides the server
from remote gateway users (admins still see it labelled).

## Operations

```
lazygate serve [--host 127.0.0.1] [--port 8787] [--config servers.json] [--skills skills.json]
               [--idle-timeout-min 30] [--server-idle-ttl-min 20]
               [--max-active-servers 8] [--max-active-tools 64]
               [--max-sessions 100] [--max-sessions-per-user 10]
               [--namespace-tools] [--tokenizer chars_per_4|o200k_base|cl100k_base]
               [--llm-config llm.json]
               [--allow-remote --allowed-host gw.example.com:443]
               [--trust-proxy 10.0.0.1] [--public-url https://gw.example.com]
```

`--namespace-tools` exposes every activated tool as `server__tool` (unless a server sets
`namespaceTools: false`), so identical upstream names do not collide. `--tokenizer` overrides
`responseOptimization.tokenizer` for token budgets, metrics, and audit rows (see
[Response optimization](reference.md#response-optimization)). The usage dashboard lists
optimization policy suggestions derived from the audit log.

- Binds to loopback by default. Any other host needs `--allow-remote`, and you must put TLS in front
  (see [Remote access / TLS](#remote-access--tls)).
  Requests whose `Host` or `Origin` isn't the gateway's own are rejected (DNS-rebinding protection).
- Sessions are closed after 30 minutes idle (and their servers are stopped), on `DELETE`, and on shutdown.
  Limits: 100 sessions in total, 10 per user.
- `GET /healthz` answers without auth.
- Audit log: `~/.config/lazygate/gateway/audit.log` (JSON lines: time, user, session, tool/action,
  server/target, ok, duration; admin mutations also carry before/after content hashes). Arguments,
  results and secret values are not logged.
- `autoActivate` servers start when a session finishes initializing, if their credentials resolve.

## OpenAI Responses API and Codex

Pass `--llm-config` to expose an OpenAI Responses-compatible model gateway from the same process. It adds authenticated `POST /v1/responses` and `GET /v1/models` routes; the MCP endpoint remains at `/mcp`.

The config maps Codex-facing model IDs to Responses-compatible upstreams. Provider keys stay in environment variables on the gateway host. Start from [`config/llm-gateway.example.json`](../config/llm-gateway.example.json):

```json
{
  "providers": {
    "bifrost": {
      "baseUrl": "https://bifrost.example.com/v1",
      "apiKeyEnv": "LAZYGATE_BIFROST_KEY"
    }
  },
  "models": {
    "gpt-6.1-sol": { "provider": "bifrost", "model": "gpt-6.1-sol" }
  }
}
```

Start the gateway with the key in its environment:

```bash
export LAZYGATE_BIFROST_KEY="…"
lazygate serve --llm-config "$HOME/.config/lazygate/gateway/llm.json"
```

Create a LazyGate personal access token and make it available to the process that starts Codex. Add a custom provider to `~/.codex/config.toml`:

```toml
model = "gpt-6.1-sol"
model_provider = "lazygate"

[model_providers.lazygate]
name = "LazyGate"
base_url = "http://127.0.0.1:8787/v1"
wire_api = "responses"
env_key = "LAZYGATE_TOKEN"
requires_openai_auth = false
```

The incoming LazyGate token is replaced with the configured provider key; it is never sent upstream. The gateway streams provider responses through without changing Responses events or tool-call IDs. The upstream must support the Responses API, including SSE streaming and tool calls. A Chat Completions endpoint alone is not compatible.

Use a model ID recognized by the installed Codex version. For namespaced LazyGate tools, start the MCP gateway with `--namespace-tools`; then response optimization policies such as `jira.fetch_doc` can match their `function_call_output` items in the Responses request. Only information-preserving optimizations are applied there; reductions marked incomplete are left unchanged because an LLM request has no LazyGate result handle. Other MCP results continue through the existing MCP response optimizer.

The `models` endpoint lists routed model IDs, but does not publish Codex-specific metadata for custom aliases. Custom model names need a Codex-compatible model catalog. Model requests are audited by user, model, duration, and status; request and response contents are not logged.

## Remote access / TLS

The gateway speaks **plain HTTP only**. For anything beyond loopback:

1. Terminate TLS on a reverse proxy (Caddy, nginx, Traefik, a cloud LB).
2. Proxy to `127.0.0.1:8787` (or whatever `--port` you use).
3. Start with `--allow-remote --allowed-host <public-host>[:port]` matching the `Host` clients send,
   and `--public-url https://…` so OAuth redirect URIs match the provider registration.

Example (Caddy):

```
gw.example.com {
  reverse_proxy 127.0.0.1:8787
}
```

```bash
lazygate serve --allow-remote --allowed-host gw.example.com \
  --public-url https://gw.example.com
```

Do not expose the gateway port directly on the public internet without TLS and Host checks.

### Docker

The image's default command is `serve` (loopback inside the container, so a bare `docker run -p`
is unreachable rather than exposed). `docker-compose.yml` passes `--host 0.0.0.0 --allow-remote`
and publishes the port on `127.0.0.1:8787` only; it also runs with `read_only: true`,
`cap_drop: [ALL]`, `no-new-privileges` and a `tmpfs` for `/tmp`. To serve remote users, keep the
loopback publish, run a TLS proxy on the host (or in the same compose project), and extend the
`command` in a compose override:

```yaml
services:
  lazygate:
    command: ["serve", "--host", "0.0.0.0", "--allow-remote",
              "--allowed-host", "127.0.0.1:8787,gw.example.com",
              "--public-url", "https://gw.example.com"]
```

Never publish `0.0.0.0:8787` directly. Set `LAZYGATE_VAULT_KEY` from a secret manager (and keep
`.env` out of git).

## Security hardening

- **Stdio servers are off in gateway mode.** Stdio children run as the gateway's OS user and share
  its filesystem, so a gateway refuses them unless `LAZYGATE_GATEWAY_ALLOW_STDIO=1` is set. For real
  isolation set `LAZYGATE_STDIO_WRAPPER` to a JSON array prefix (for example
  `["docker","run","--rm","-i","--network=none","node:24-slim"]`, or a `bwrap`/`nsjail` command); every
  stdio child is then launched as `<prefix> <command> <args…>`, and setting it also enables stdio. Relative
  paths in stdio `args` resolve against the scratch directory, so use absolute paths. When it is
  set, each session's children get a private scratch working directory (`mkdtemp`, never the config
  dir, deleted when the session ends) and the gateway tightens permissions on `~/.config/lazygate`
  at startup (directories `0700`; `vault.key`, `secrets.json`, `vault.json`, `tokens.json`, `profiles.json`,
  `audit.log`, `tokens/`, `clients/` `0600`). **This is not isolation.** A child can still read any file the
  gateway user can, including other tenants' OAuth tokens and `secrets.json`, by absolute path.
  Multi-tenant deployments should keep stdio off (use HTTP servers) or run each tenant's stdio
  servers in separate containers/VMs.
- **Failed logins are audited and rate limited.** 401s on `/mcp` and `/ui/api`, admin-only denials
  (403), session-id/user mismatches and successful session creation are written to `audit.log`
  (`auth.failed`, `auth.denied`, `session.mismatch`, `session.create`, with the peer IP; never token
  values). More than 20 failed attempts per minute from one address get `429` with `Retry-After`.
  Behind a proxy the peer is the proxy, so also rate limit there. `GET /ui/api/audit` reads only the
  last 1 MB of the log.
- **Skill provenance.** `load_skill` marks plugin / migrated skills (`Source: plugin:<name>`) and warns
  when a skill's body changed since it was first seen (hashes in `~/.config/lazygate/skills-hashes.json`).
  The catalog shows `changed`; an admin accepts a reviewed change with
  `POST /ui/api/skills/<name>/ack-hash`.
- **Startup warnings** flag shared-scope servers (stdio included) visible to more than one group, and
  catalog entries without `groups` when more than one user has a token.
- Skill `prompt.context` entries can only reach private networks with `"allowPrivate": true`.

## OAuth Connect

For HTTP servers with `oauth` (and usually `auth.scope: "user"`):

1. Call `connect_server` from the client, or click **Connect** in the UI.
2. Open the returned `/oauth/start` URL, confirm “connecting as …”, continue to the provider, and land
   on `/oauth/callback` (a short-lived HttpOnly cookie binds the flow to that browser).
3. Call `activate_server` — the gateway uses the stored per-user token (no browser on the host).

Shared OAuth (`auth.scope: "server"`) is connected once by an admin. Pass
`--public-url https://gw.example.com` so the redirect URI matches what you registered with the provider
(and with dynamic client registration).

`disconnect_server` removes your API keys and OAuth token for that server.

### Stdio-style local OAuth (Claude / Cursor loopback)

Providers like Slack register **`http://localhost:3118/callback`**, not the gateway’s
`http://127.0.0.1:8787/oauth/callback`. For those apps, log in on the machine with the loopback
listener instead of Connect:

```bash
# servers.json should include the pre-registered client + port, e.g. Slack/Claude:
#   "oauth": { "clientId": "1601185624273.8899143856786", "callbackPort": 3118 }
lazygate oauth login slack --user mmalta   # opens browser → localhost:3118/callback
```

That stores the token under `~/.config/lazygate/tokens/users/<user>/` (HTTP default is per-user).
Then `activate_server` / the UI work without gateway Connect. Use `--force` to re-authorize.

## Dynamic skill prompts

Installed skills appear as MCP **prompts** (`prompts/list` / `prompts/get`) as well as via
`discover_skill` / `load_skill`. Add a `prompt` block in `skills.json` (or Manage skills →
Dynamic prompt) for parameterized templates and live context fetches — see
[Dynamic prompts](reference.md#dynamic-prompts-arguments--context).

**Cursor slash menu:** when Cursor re-initializes a dropped session (for example after the
gateway restarts), it does not call `prompts/list` or `resources/list` again and keeps its first
snapshot. lazygate sends `notifications/prompts/list_changed` and `resources/list_changed`
shortly after each session initializes, so newly installed skills show up without restarting
Cursor. Skills that share a name with a catalog MCP server are advertised as `skill:<name>`.

Set `LAZYGATE_DEBUG_RPC=1` on `lazygate serve` to log the JSON-RPC methods each client sends.

## What the POC does not do

- No OIDC / corporate SSO; TLS is expected at a reverse proxy (see above). OAuth Connect uses the
  gateway's own `/oauth/callback` (set `--public-url` when behind a proxy). The vault is a local
  encrypted file, not a database.
- Upstream processes are per session, not pooled across a user's sessions.
- Per-user skills, containers for stdio servers, and metrics.
