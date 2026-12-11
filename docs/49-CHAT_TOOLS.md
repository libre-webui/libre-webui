---
sidebar_position: 49
title: 'Chat Tools'
description: 'Native tool calls in Chat: built-in tools, OpenAPI and MCP servers, approvals, and the egress policy.'
slug: /CHAT_TOOLS
keywords: [tools, tool calls, mcp, openapi, approvals, function calling]
---

# Chat Tools

Chat can let the model call tools. A turn with tools enabled runs a native
multi-round loop: the model requests a tool, Libre WebUI executes it under
the invoking user's identity and permissions, the result goes back to the
model, and the loop continues until the model answers — up to eight rounds
per turn, with at most eight calls per round. Stop cancels the model call,
any in-flight tool call, and any pending approval wait.

Tool calls are recorded as normalized events (`chat.tool-call.v1`,
`chat.tool-result.v1`, `chat.approval.v1`) that flow identically over the
private WebSocket path and the durable event stream, so a refresh or a
reconnect replays the same state. The completed turn stores its calls, with
bounded result previews, on the assistant message.

## Enabling tools

Tools are off by default. An administrator opens them under Settings → User Management → Access & policies → Tool access
(admins-only or all users); each turn then opts in through the wrench in the
composer, which opens a picker: a master switch plus one checkbox per
built-in tool and per registered server, so a turn runs with exactly the
tools you choose. The picker can narrow what a profile binds, never widen
it. Private (incognito) chats never offer tools: a tool call is an
outward-facing action and can leave approvals and audit records.

The **Tool access** switch saves immediately. Click it, or use `Tab` to focus
it and `Space` to toggle it. Changing access keeps the Settings window and
its scroll position in place.

An assistant profile (persona) can scope the offered tools: bound tool
servers, a subset of built-in tools, bound skills, and bound knowledge
collections restrict what the model sees for sessions using that profile.

## Built-in tools

Thirteen first-party tools ship with Chat (all read-only except the
note and calendar mutation tools, which go through the side-effect
approval flow):

- `web_search` — the admin-configured search engine, honoring the web-search
  access mode.
- `search_documents` — hybrid search over the user's uploaded documents
  and knowledge collections, including collections shared with them
  (profile bindings can scope the collections); each passage is cited
  with its chunk and source location.
- `list_documents` — lists the documents in this chat's scope with their
  ids, types, and sizes, so the model can decide what to read.
- `read_document` — reads a bounded window of one available document by id
  and offset, labeled with its source location, for iterating through a
  file that retrieval alone cannot answer from.
- `load_skill` — loads a skill's full instructions by slug; the tool's
  description carries the manifest of the user's enabled skills, so skills
  stay lazy until the model needs one. If the skill bundles companion
  files, the loaded instructions end with the file inventory.
- `read_skill_file` — reads one companion file bundled with a skill, by
  slug and relative path, so a large reference document costs no context
  until the model actually opens it.
- `list_notes` — lists the user's own and shared notes with their ids.
- `read_note` — reads one note's full content by id.
- `create_note` — creates a note (side-effecting, requires approval).
- `update_note` — replaces a note's content; the previous state is kept as
  a restorable revision, so a model edit is always reversible
  (side-effecting, requires approval).
- `list_calendar_events` — lists the user's calendar events, own and
  shared, in an epoch-millisecond range.
- `create_calendar_event` — creates a calendar event (side-effecting,
  requires approval).
- `delete_calendar_event` — deletes one calendar event by id
  (side-effecting, requires approval).

## Tool servers

Administrators register external tool servers under **Settings → Tools**
(starter templates there prefill the form, including a safe public demo
API):

- **OpenAPI**: a JSON OpenAPI 3.x specification is fetched once and pinned
  with a SHA-256 digest. Each operation becomes a tool; `GET` operations are
  classified read-only and everything else as a side effect until an
  administrator overrides the classification per tool. Execution rebuilds
  the call from the pinned operation — model arguments never choose the
  destination.
- **MCP (Streamable HTTP)**: the server's tool list is fetched over JSON-RPC
  and pinned the same way. `annotations.readOnlyHint` marks a tool
  read-only. stdio MCP servers are deliberately unsupported: external
  processes never run inside the web process.

A changed inventory only takes effect when an administrator refreshes the
server, which advances the pinned revision and preserves per-tool overrides.
Per-server availability is admins-only, all users, or grant-based through
the shared resource-grant model (user and group grants on the tool server).

### Credentials

Servers that require authentication use per-user credentials (bearer token
or a named header). Each secret is encrypted with additional authenticated
data binding it to the exact user and server, entered by each user under
Settings → Tools, and never shared between accounts.

### Interactive OAuth (MCP)

An MCP server can also sign each person in for themselves. Register it with
the **Interactive OAuth** authentication mode and Libre WebUI reads the
`WWW-Authenticate` challenge the server answers with, follows it to the
protected-resource metadata, then to the authorization server's metadata,
and registers a client dynamically (RFC 7591) when the authorization server
offers registration. Providers that do not register clients automatically
take an administrator-supplied client id, and optional secret, on the
registration form; the secret is encrypted alongside the discovered
endpoints.

Each person then presses **Connect** on the server's card and is redirected
to the provider. The flow uses PKCE (S256) with CSRF state and the PKCE
verifier held in an HttpOnly cookie scoped to that one server. The callback
exchanges the code on the server, stores the tokens encrypted with the same
user-and-server binding as a static secret, and sends the browser back to
the app with a status flag — access and refresh tokens never reach the
page. Access tokens refresh automatically a minute before expiry, once per
person and server even when several tool calls race. When a refresh is
impossible the tool call comes back asking to reconnect rather than failing
anonymously. **Disconnect** removes that person's tokens and leaves the
registration in place; deleting the server forgets the discovered
configuration as well.

A server that refuses an unauthenticated tool listing is still registered:
its inventory is pinned on the first successful connection (and on any
administrator refresh), so nothing is offered to a model before it is
known.

### Egress policy

Every tool request resolves its destination itself, refuses private,
loopback, and metadata address space, and pins the connection to the
resolved address so a DNS rebind cannot redirect the call. Redirect
responses are refused. Responses are size-capped and every call carries a
hard timeout. Exact internal hostnames can be allowed with
`TOOLS_PRIVATE_NETWORK_ALLOWLIST` (comma-separated); allowlisted hosts stay
pinned and capped. Tool output re-enters the model as untrusted text.

## Approvals

Read-only tools run without asking. A side-effecting tool pauses the turn
and asks the user: allow once, allow for this chat, always allow this tool
on this server, or deny. Decisions are durable — an "always" grant survives
restarts and is revocable under Settings → Tools — and a pending request
expires after
two minutes, which the model sees as a denial. Denials and timeouts never
execute the call. Every decision and every call leaves a redacted security
audit event.

## Examples

Turn the wrench toggle on in the composer first; every example below is a
normal chat message.

### `web_search` — look something up

> What changed in the latest SQLite release? Search the web before
> answering.

The model calls `web_search` with a query like
`{"query": "SQLite latest release changelog"}`, the call card shows the
result snippets it received, and the reply cites what it found. Requires
web search to be configured and allowed for your account.

### `search_documents` — ask your own files

Upload a PDF or add documents to a knowledge collection, then:

> Search my documents for the termination clause and quote it exactly.

The model calls `search_documents` with
`{"query": "termination clause"}` and receives matching passages labeled
with their source document, so the answer can quote and attribute them.

### `load_skill` — apply a saved skill

Create a skill under **Settings → Skills** (say `$release-notes` — how you
like release
notes written), then:

> Draft release notes for this diff using $release-notes.

The model sees the skill in its manifest, calls
`load_skill {"slug": "release-notes"}` to fetch the full instructions, and
follows them. Typing `$` in the composer autocompletes your skill slugs.

### An OpenAPI server — for example a weather API

1. **Settings → Tools → Register server**: name `Weather`, kind `OpenAPI`,
   base URL
   `https://api.example-weather.dev`, spec URL
   `https://api.example-weather.dev/openapi.json`, auth mode `bearer`.
2. The spec is pinned and its operations appear as tools — say
   `getForecast` (GET, read-only) and `createAlert` (POST, side effect).
3. Each user who wants it saves their own API key on the server's card.
4. In chat:

   > What's the forecast for Montreal this weekend?

   The model calls `weather__getForecast {"city": "Montreal"}` and it runs
   immediately — read-only tools never prompt.

   > Alert me if it drops below -20 tonight.

   `weather__createAlert` is a side effect, so the turn pauses with an
   approval card: **Allow once**, **Allow for this chat**, **Always
   allow**, or **Deny**. Nothing is sent until you choose.

### Exa MCP — search and fetch the web

In **Settings → Tools → Start from a template**, choose **Exa** to prefill
an MCP registration with:

```text
https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa
```

The URL selects `web_search_exa` and `web_fetch_exa` using
[Exa's tool selection parameter](https://exa.ai/docs/reference/exa-mcp).
The template uses no authentication and limits access to administrators by
default. Review the form and select **Save** to connect and pin
the tool inventory. Opening or cancelling the template does not contact Exa.
Search queries and requested URLs are sent to Exa when these tools run.

### Floo MCP — build and run production web apps

In **Settings → Tools → Start from a template**, choose **Floo** to prefill
an MCP registration with:

```text
https://api.getfloo.com/mcp
```

[Floo](https://getfloo.com/docs/guides/mcp) gives the model tools to build
and run production web apps: hosting, Postgres, auth, scheduled jobs, and
storage. The template limits access to administrators by default and uses
bearer authentication, so each person who uses it saves their own Floo API
key (`FLOO_KEY`) on the server's card; the key is stored encrypted and
never shared between accounts. Floo also supports OAuth, so an
administrator can switch the auth mode to **Interactive OAuth** on the
registration form before saving instead. Review the form and select
**Save** to connect and pin the tool inventory. Opening or cancelling the
template does not contact Floo. Tool arguments are sent to Floo when these
tools run, and side-effecting tools still go through the approval flow
above. Floo offers a 7-day free trial.

### An MCP server — for example an issue tracker

1. **Settings → Tools → Register server**: name `Issues`, kind `MCP`, base
   URL
   `https://mcp.example-tracker.dev/mcp`, auth mode `header` with header
   name `X-Api-Key`.
2. Its tool list is pinned; tools marked read-only by the server (like
   `search_issues`) run freely, everything else (like `create_issue`) asks
   first.
3. In chat:

   > Find open issues mentioning "database lock" and file a new one
   > summarizing the pattern.

   `issues__search_issues` runs immediately; `issues__create_issue` shows
   the exact arguments in the approval card so you can read what would be
   filed before allowing it.

## Environment variables

| Variable                          | Effect                                                                      |
| --------------------------------- | --------------------------------------------------------------------------- |
| `TOOLS_ACCESS_MODE`               | Pin the tools feature to `admins` or `all-users` and lock the admin toggle. |
| `TOOLS_PRIVATE_NETWORK_ALLOWLIST` | Exact hostnames tool servers may resolve to private addresses (comma list). |

## Boundaries

- Tool calls run on the WebSocket path (private-session transport is
  excluded by design) and the durable generation path used for persisted
  chats. The legacy REST streaming endpoint does not run the tool loop.
- [Channel @model mentions](./54-CHANNELS.md#model-replies) run the same
  loop against the mentioning member's catalog, with one difference: there
  is no one to prompt, so a side-effecting tool without a standing approval
  is declined immediately instead of waiting. Read-only tools run normally.
- [Work agents](./33-WORKSPACES.md#connected-tools-mcp-and-openapi-servers)
  call the same servers through the same gateway: network-enabled runs
  only, credential-less servers filtered at offer time, side-effecting
  tools gated by Work approvals.
- Gemini and agent CLI models do not receive tools; Ollama,
  OpenAI-compatible, Responses-API, and Anthropic providers do.
- Interactive OAuth is MCP-only: an OpenAPI server still uses a static
  per-user credential. The flow is the authorization-code grant with PKCE;
  device-code and client-credentials flows are not offered, and an
  authorization server that publishes no metadata (or no registration
  endpoint and no administrator-supplied client id) cannot be connected.
- Discovered OAuth endpoints must be https; plain http is accepted only for
  loopback, for a provider running on the same machine during development.
- The redirect URI is derived from `BASE_URL` (or the first `CORS_ORIGIN`),
  so that value must be the address the browser actually reaches and must
  be registered with providers that pin redirect URIs.
