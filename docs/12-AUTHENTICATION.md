---
sidebar_position: 1
title: 'Authentication & Security'
description: 'Authentication, first-user setup, OAuth, roles, Turnstile, and session security in Libre WebUI.'
slug: /AUTHENTICATION
keywords:
  [libre webui authentication, user management, jwt security, oauth, turnstile]
image: /img/social/12.png
---

# Authentication & Security

Libre WebUI uses local user accounts and server-side sessions. A fresh installation
always permits one local administrator bootstrap. Public registration for every
later local or OAuth account is closed by default.

The sign-in page includes a language selector beside the theme control. You
can choose your preferred language before signing in; the selection is saved
in the current browser and applies to sign-up as well.

## First-Time Setup

When the database has no users:

1. Libre WebUI shows the first-time setup flow.
2. The user creates the first local account.
3. The account is assigned the `admin` role.
4. Every later public registration stays closed unless explicitly enabled.

Existing databases keep their current users and roles.

## Local Accounts

Local signup requires:

- Username
- Password between 12 characters and 72 UTF-8 bytes, with uppercase,
  lowercase, and a number
- Optional email

Passwords are hashed with bcrypt before storage. Login and signup routes are rate-limited:
password sign-in takes 5 attempts per 15 minutes from one client address, and 20 per
15 minutes for one account from all addresses together. While an account's limit is
reached, password sign-in for it answers `429`, with the right password too; passkey
sign-in and sessions already open are not affected.

## Managing Users

Administrators open **Settings → User Management** to manage the instance.
The `/users` URL opens the same settings area, starting with the account list.
Administration is divided into five sections:

- **Users:** accounts, pending registration approvals, account creation and
  editing, deletion, and two-factor recovery.
- **Groups:** group memberships and the effective-access lookup.
- **Access & policies:** Work access and runtime policies, Ollama settings,
  model downloads, web search, Agents, tools, voice permissions, and the
  outgoing mail server for email notifications.
- **Security:** the instance two-factor policy and the security audit log.
- **Defaults:** the theme used for sign-in and accounts without a personal
  theme preference.

Search the user list by username or email, and filter it by role to find the
right account. Pending registrations remain separate from active accounts so
approval work is easy to identify. Clear the search and role filter to return
to the complete account list.

**Create User** and **Edit User** open focused account forms. A blank password
when editing keeps the current password. Deletion and two-factor reset ask for
confirmation for the selected account before making a change.

Section navigation supports the arrow keys, Home, and End, including
right-to-left layouts. Switching sections preserves unfinished forms while
User Management remains open. Other sections load when first opened, so
opening the account list does not also load every policy and audit control.

## Registration Approval

Public registration does not grant access by itself. Every account created
through the public signup form or through an OAuth provider starts in a
`pending` state and must be approved by an administrator before it can sign in.

The one exception is bootstrap: the first real account on an empty database is
created `active` with the `admin` role, atomically, so a fresh install still
produces a working administrator. Every later registration waits for review.

What a pending user sees:

- Signup succeeds but returns no session token. The API responds `202` with
  `approvalRequired: true`, and the UI explains that an administrator has to
  approve the account.
- A password sign-in with correct credentials is refused with `403` and the
  code `ACCOUNT_PENDING` ("Your account is waiting for administrator
  approval"). An OAuth sign-in redirects back to the login page with
  `?approval=pending`.
- Account status is re-read from the database on every authenticated request,
  so a session can never outlive an account's `active` status.

What an administrator sees:

- User management shows a **Pending approvals** card listing waiting accounts,
  each with an **Activate account** action and a reject action. Rejection is
  deletion; there is no separate suspended state.
- Administrators are notified in the app while signed in: a badge on the Users
  entry and a toast when new registrations arrive. The pending-approvals
  summary is polled about once a minute
  (`GET /api/users/pending-approvals`, admin-only).
- Approval (`PATCH /api/users/:id/approve`, admin-only) records which
  administrator approved the account and when. It does not change the role:
  approved accounts keep the `user` role until an administrator promotes them.
  Approval takes effect on the user's next sign-in attempt; nothing needs to
  be recreated.

Existing accounts are unaffected by an upgrade: only accounts created through
public registration after the feature shipped start as pending. Accounts
created by an administrator from user management are active immediately.

### Enable public registration deliberately

Registration defaults to disabled. Set the backend environment variable below
only while new local or OAuth accounts should be accepted:

```env
ENABLE_SIGNUP=true
```

Return it to `false` after any planned registration window.
Existing local and OAuth users can still sign in, and administrators can still
create accounts from user management while public registration is closed.

An empty database always permits one local administrator, even when
`ENABLE_SIGNUP=false`; OAuth cannot claim that bootstrap slot. For a private
remote deployment, place the hostname behind an identity allowlist such as
Cloudflare Access before starting the application, then create the initial
administrator through that protected route.

## Roles

| Role    | Purpose                                                                                       |
| ------- | --------------------------------------------------------------------------------------------- |
| `admin` | Instance administration, user management, system settings, and trusted Work runtime operation |
| `user`  | Normal chat, model, persona, document, and settings workflows                                 |

Model installation, deletion, copying, pushing, and unloading are restricted to
administrators because these operations change host resources.

### Work Access

Work is restricted to administrators by default because it lets a selected
model execute arbitrary commands inside a managed container. An administrator
can open Work to all active users from **Settings → User Management → Access &
policies**; the setting
persists across restarts and takes effect immediately, including for open
terminal sessions. Host-folder workspaces remain admin-only in every mode
because they bind-mount server paths. Treat everyone granted Work access as
a trusted runtime operator, not only as a WebUI user.

Admin authorization is checked against the current database role rather than
only the role cached in an existing JWT. Demoting an administrator therefore
revokes Work access immediately. The backend then attempts to abort active runs
and stop the user's Work containers and previews while preserving task records
and named volumes. If Docker cleanup fails, access remains revoked, the role
change reports the cleanup failure, and the operator must restore Docker access
and retry cleanup.

Deleting a user is destructive for that user's Work data. Libre WebUI first
stops their managed containers and removes their Work volumes, then deletes the
account and database records. If Docker cannot prove that cleanup succeeded,
the account deletion fails so an administrator can correct the runtime problem
and retry.

### Groups and Resource Grants

Administrators can create groups and manage memberships from **Settings → User
Management → Groups**. Groups are principals for resource grants: the owner of a
chat, note, document, knowledge collection, folder, persona, prompt,
skill, or calendar can grant `read`, `write`, or `admin` access to a user
or a group through the access API — every shareable surface uses the same
share dialog (see [Sharing](./56-SHARING.md)) — and administrators can
scope registered tool servers to users or groups the same way. Resources stay private by default — the global `admin` role does not
grant access to other users' content. Membership is evaluated at request
time, so removing a member revokes group-granted access immediately. The
"effective access" view in the Groups section answers "why can this
user access this?" by listing their role, groups, feature access, and every
grant that reaches them.

### Security Audit Log

Security-sensitive actions — logins and failures, logouts, session and token
revocations, user, group, grant, and token changes — are recorded in an
append-only audit log that is separate from usage analytics. Details are
redacted before they are stored: secret-like keys are dropped and payload
sizes are capped, so passwords, tokens, and prompt content never enter the
log. Group and grant mutations write their audit event inside the same
database transaction, so a change cannot exist without its trail.
Administrators can query the log from **Settings → User Management → Security**; retention
defaults to 180 days (`AUDIT_RETENTION_DAYS`).

## Sessions

Every sign-in creates a session record on the server. The record is the
authority: it holds the deadlines, the sign-in method and whether the session
was ended, and every request is checked against it. Signing out or revoking a
session takes effect at once on every replica and closes its live WebSocket
connections.

### Where the session lives

In a browser the session is an `HttpOnly` cookie when the interface and API
share an origin. Page scripts cannot read the cookie. The
sign-in response gives the page the account and session deadlines without
returning a token.

- The cookie is `__Host-libre_session` over HTTPS (`Secure`, host-only) and
  `libre_session` over plain HTTP. It is `SameSite=Strict` with `Path=/`.
- The server honours the cookie only for requests made by its own pages. A
  request that carries an `Origin` header must come from the server's own
  origin, or from an origin named exactly in `CORS_ORIGIN` or `BASE_URL`.
  `*`, private-network ranges and the opaque origin `null` never qualify. A
  request that changes something must always say where it came from; one that
  does not is refused with `403 CROSS_ORIGIN_REQUEST`.
- A native client (the macOS app, a script that signs in with a password) has
  no page and no cookie jar tied to one. It receives a session token in the
  sign-in response and sends it in the `Authorization` header. An instance
  that is only used from browsers can refuse those tokens with
  `SESSION_BEARER_MODE=off`. API keys are not affected by that setting.
- An interface hosted on a different origin than the API cannot hold the
  cookie and keeps signing in with a token in page storage. Serve the
  interface from the API's own origin, which every packaged deployment does,
  to get the cookie. `SESSION_BEARER_MODE=off` requires it.
- A WebSocket connection never carries the session. The page exchanges the
  session for a short-lived, one-use ticket, and the connection closes when
  the session ends.

The server marks its own responses with the header `X-Libre-Auth: 1`. The
interface uses it to tell the server's own `401` from one written by a proxy
or by a replica that is still being updated. After an unmarked `401` it asks
again, three times over about four seconds, and a cookie session is never
ended by one. A stored token has no such assurance, because an instance that
predates the mark refuses an expired token the same way: when the refusal
lasts through the retries and the browser holds no cookie session, the token
is dropped and the sign-in page is shown. Reverse proxies must pass the
header through: without it the interface cannot tell that a cookie session
has ended and keeps asking instead of showing the sign-in page.

### Deadlines

A session ends at whichever deadline comes first.

| Deadline | Setting                | Default | Accepted values                                            |
| -------- | ---------------------- | ------- | ---------------------------------------------------------- |
| Idle     | `SESSION_IDLE_TIMEOUT` | `3d`    | A duration such as `30m`, `8h`, `3d`; at least `5m`; `off` |
| Absolute | `JWT_EXPIRES_IN`       | `7d`    | A duration such as `12h` or `30d`; at most `90d`           |

Both deadlines are part of the database query that admits a request, so every
replica agrees and no clock on the client plays a part. Using the session
moves the idle deadline. Nothing moves the absolute one: it is fixed when the
person signs in.

A `SESSION_IDLE_TIMEOUT` that cannot be read stops the server at start-up
rather than switching the limit off. A `JWT_EXPIRES_IN` that cannot be read,
or is zero, falls back to `7d`, and a value above `90d` is shortened to `90d`.
Both cases are logged.

### Sessions tied to the browser

When the browser can hold a key (any HTTPS page, or `localhost`), the
interface creates a P-256 key pair that cannot be exported from the browser
and registers its public half with the session. From then on the cookie is
valid for 30 minutes at a time and is renewed only by proving possession of
the key: the server sends a challenge and the browser signs it. A cookie
copied out of the browser, from a backup, a proxy log or malware reading the
cookie store, stops working within 30 minutes because the key does not leave
with it.

- Renewal runs in the background shortly before the cookie expires and when a
  tab becomes visible again. Tabs coordinate, so only one of them renews.
- After a renewal the previous cookie is accepted for 60 more seconds, so
  requests already on their way are not refused. One presented later is
  refused and recorded in the audit log as `auth.session.stale-credential`:
  either a copy is in use, or a browser was restored from a backup.
- `SESSION_BINDING` selects the policy. `preferred` (the default) ties every
  browser that can hold a key. `required` also ends a browser session that
  has not registered a key within two minutes of signing in; use it only
  where every browser reaches the server over HTTPS or `localhost`, because a
  page on plain HTTP cannot create the key. `off` never ties sessions.

Settings → Sessions marks a session that is tied to its browser.

### Upgrading from an earlier release

Keep the same strong `JWT_SECRET` to preserve existing sessions. On its first
visit to the new same-origin interface, a browser exchanges a valid 0.46.3
token for a cookie. The original session ends and the new session keeps the
original sign-in time and absolute deadline. If the exchange sets a cookie
but the response is interrupted, the browser checks the cookie with the
server before discarding the session. A temporary renewal outage preserves
the browser key and the page retries automatically. Users must sign in again if the
old server generated a temporary secret, you replace the secret, or their
session has expired, gone idle or has no session record.

The [team upgrade procedure](26-ENVIRONMENT_VARIABLES.md#team-upgrades)
describes the one-way PostgreSQL handoff from 0.46.3 and the standard stopped
upgrade. Keep the public origin and the signing and storage secrets unchanged.
Keep new browsers on the new servers once they can exchange a token. An old
server cannot read a new cookie. Refresh older tabs to load the new renewal
client. Long-lived connections can reconnect during the handoff.

### Several tabs, and coming back

Signing in or out in one tab applies to the other tabs at once. When a session
ends while a page is open, the page is remembered: after signing in again the
interface returns to it, including after provider sign-in. A deliberate
sign-out forgets it. Cancelled or failed provider sign-in discards its pending
destination.

### Reviewing sessions

Settings → Sessions lists each session with its sign-in method, first and last
activity and expiry, and says of an ended session whether it was signed out,
expired or went idle. Revoking a session there, or choosing "Sign out other
sessions", ends it immediately. A new password ends every session that was
opened with the old one; an administrator who changes their own password
keeps only the session they are using.

### The signing secret

Session credentials are signed with `JWT_SECRET`. Set a long random value
wherever more than one process serves the application, and wherever the
secret should not be kept in the data directory:

```env
JWT_SECRET=replace-with-the-output-of-openssl-rand-hex-64
```

When `JWT_SECRET` is not set, the server generates a secret the first time it
starts and keeps it in the data directory as `.jwt_secret`, readable only by
the account the server runs as. Sessions then survive a restart, and a backup
of the data directory carries the secret. If the file cannot be written the
server says so and uses a secret that lasts until the process stops. Team mode
has no shared data directory and requires `JWT_SECRET`.

For local SQLite development, a copy of the v0.46.3 `backend/.env.example`
may still contain its public placeholder. The development server ignores
that exact value and generates a private key in the data directory. Sign
in once after upgrading. The server leaves the copied file unchanged.

The server otherwise refuses to start with a `JWT_SECRET` shorter than 32 characters, or
with a value copied from an example file (one that begins with `your-` or
`replace-with-`). Anyone holding one signed credential can find a short
secret by trying candidates, and the examples are public. Changing
`JWT_SECRET`, or deleting `.jwt_secret`, signs everyone out.

### Session settings

| Variable               | Default     | Purpose                                                                                   |
| ---------------------- | ----------- | ----------------------------------------------------------------------------------------- |
| `JWT_SECRET`           | generated   | Signs session credentials; at least 32 characters, kept in the data directory when unset  |
| `JWT_EXPIRES_IN`       | `7d`        | Absolute session lifetime, at most `90d`                                                  |
| `SESSION_IDLE_TIMEOUT` | `3d`        | Idle limit; a duration of at least `5m`, or `off`                                         |
| `SESSION_BINDING`      | `preferred` | Tie browser sessions to a key in the browser: `preferred`, `required` or `off`            |
| `SESSION_BEARER_MODE`  | `on`        | `off` refuses session tokens in the `Authorization` header; the cookie is the only way in |

## Confirming Identity for Sensitive Actions

A signed-in session proves who signed in, not who is using it now. Actions
that create lasting access or change who can sign in therefore ask for a
recent proof of identity: the sign-in itself, or a confirmation made inside
the session. The proof is a timestamp on the server's session record; nothing
the client holds can extend it.

These actions ask for it:

- creating an API key;
- enrolling, activating or disabling an authenticator app, and creating new
  recovery codes;
- registering or removing a passkey;
- creating, changing, approving or deleting a user, and resetting a user's
  two-factor enrollment;
- changing the two-factor policy or the identity confirmation policy;
- revealing the database encryption key during first-time setup.

When the proof is older than the confirmation window, the server answers
`403 IDENTITY_CONFIRMATION_REQUIRED` and the interface shows a dialog. The
person confirms with whatever the account has:

- the account password, together with a code from the authenticator app when
  two-factor authentication is on;
- a passkey;
- signing in again through the provider the session came from. An OpenID
  Connect provider is asked to authenticate the person again and must report
  that it did. GitHub and Hugging Face cannot report that. For an account
  without a passkey a completed sign-in through them is accepted as the
  proof, because there is no other. Once the account has a passkey, the
  passkey is the only proof accepted and signing in again no longer counts.

After password or passkey confirmation, the interface retries the action
automatically. Provider confirmation reloads the interface. It returns you
to the saved page, where you must repeat the action.
Five failed confirmations end the session, and each account is limited to ten
attempts in fifteen minutes across all replicas.

A client that signs in with a token confirms the same way: it sends the
password, and the code where the account needs one, to
`POST /api/auth/identity-confirmation` and repeats the action. A refused
confirmation is a `401` without a code and leaves the session in place. A
`401` that carries a code, such as `SESSION_ENDED` after the fifth failure,
means the session is over.

The window is five minutes by default. Administrators change it, from one
minute to one hour, or switch the requirement off, under **Settings → User
Management → Security**. Changing the policy itself requires a confirmation.
`IDENTITY_CONFIRMATION_MODE` (`required` or `off`) and
`IDENTITY_CONFIRMATION_WINDOW_SECONDS` (60 to 3600) pin either value so it
cannot be changed from the interface. If the saved policy cannot be read, the
requirement applies.

An API key can never perform an account-security action such as creating
another key, whatever its scopes. A key with the `admin` scope can manage
users: it was created behind the confirmation itself and exists for that
purpose.

The native macOS client asks for the account password, and for the
authenticator code where the account has one, then repeats the action. An
account that confirms with a passkey or through its sign-in provider completes
the action from the web interface, because the native client can present
neither. A build of that client from before this step reports the refusal
instead: its user administration works within the window after signing in,
and later the action is completed from the web interface.

## Two-Factor Authentication and Passkeys

Settings → Sessions manages both second factors and passwordless sign-in:

- **Authenticator app (TOTP).** Enrollment shows a base32 secret and an
  `otpauth://` link for any authenticator app; confirming the first 6-digit
  code activates it and reveals ten one-time recovery codes. After that,
  password login returns a short-lived challenge instead of a session, and
  `POST /api/auth/mfa/verify` completes the sign-in with a TOTP code or a
  recovery code. Each accepted code's timestep is recorded, so an intercepted
  code cannot be replayed; recovery codes are stored only as keyed one-way
  lookup tokens and each works exactly once. Disabling or regenerating
  recovery codes requires re-proving a factor.
- **Passkeys (WebAuthn).** "Sign in with a passkey" performs a passwordless
  login with a discoverable credential; user verification (screen lock,
  biometric, or PIN) is required at registration and sign-in. Attestation is
  accepted as `none`, ES256 and EdDSA credentials are supported, and
  credential material is encrypted at rest with the id kept as a keyed
  lookup token. Challenges are one-use and expire after five minutes; a
  nonzero signature counter that fails to advance is rejected as a clone
  signal. Passkeys need a secure (HTTPS) origin, or `localhost` in
  development; set `WEBAUTHN_RP_ID` when the instance is reached under more
  than one hostname.

The MFA challenge token issued after a correct password is signed with a
secret derived from (but distinct from) `JWT_SECRET`: it can never
authenticate an API request, is bound to one account and one purpose, and is
consumed on success. A passkey answer is likewise bound to its purpose: one
given to sign in cannot confirm identity for a sensitive action, and the
reverse.

Administrators can require a second factor for every account (**Settings → User
Management → Security**, or pin it with `MFA_REQUIRED_MODE=required`). Users
without one are walked through enrollment at their next sign-in before a
session is issued. If the saved policy cannot be read, sign-in fails rather
than proceed as if the policy were optional. Administrators can also reset a user's TOTP enrollment
from the user list for account recovery; passkeys are left in place because
the user manages them from settings. Enrollment, activation, verification
failures, disabling, policy changes, passkey registration/removal, and admin
resets are all recorded in the security audit log.

MFA applies to password logins. OAuth and OIDC sign-ins rely on the identity
provider's own second factor and are not challenged again. API tokens are
unaffected: they never touch session authentication.

## API Tokens

Settings → API keys mints personal access tokens (prefix `lwk_`) for
programmatic use. The secret is shown once and stored only as a hash. Each
token carries an explicit scope list (`chat`, `models`, `documents`, `notes`,
`personas`, `media`, `work`, `admin`); the backend maps every route family to
a required scope, so a notes-only token cannot touch chats or administration,
and session management is never reachable with a token. The scope is judged
on the path the server routes by, so the letter case of a request path, or a
full URL on the request line, changes nothing. A token is checked
against its scopes and its rate limit on every route, including those that
also answer without authentication. Tokens track last use, can be revoked at
any time, and are rate-limited per token across replicas; when the limit
cannot be counted the request is refused with `503` rather than let through.
Admin-scoped tokens can be minted only by administrators and still require
the account to hold the admin role when used. A `chat`-scoped token is also
the key for the OpenAI-compatible [public `/v1` API](./53-PUBLIC_API.md).

Every new key expires. A key created without a lifetime lasts 90 days, and no
key can be created for longer than 365 days. Creating a key asks for a recent
proof of identity (see above).

| Variable                     | Default | Purpose                                                           |
| ---------------------------- | ------- | ----------------------------------------------------------------- |
| `API_TOKEN_DEFAULT_TTL_DAYS` | `90`    | Lifetime of a key created without one                             |
| `API_TOKEN_MAX_TTL_DAYS`     | `365`   | Longest lifetime a key may be given; the default cannot exceed it |

Keys created by earlier releases without an expiry keep working and are
marked "never expires" in Settings → API keys. Replace them with expiring
keys and revoke them.

## Cloudflare Turnstile

Turnstile protects password login and signup when both keys are configured:

```env
TURNSTILE_SITE_KEY=...
TURNSTILE_SECRET_KEY=...
TURNSTILE_EXPECTED_HOSTNAME=chat.example.com
```

The frontend assigns distinct `login` and `signup` actions. The backend verifies
the token with Cloudflare and rejects a response whose hostname or action does
not match the request. `BASE_URL` supplies the expected hostname when
`TURNSTILE_EXPECTED_HOSTNAME` is not set explicitly.

If either key is missing, Turnstile is disabled.

## GitHub OAuth

Configure:

```env
GITHUB_CLIENT_ID=...
GITHUB_CLIENT_SECRET=...
GITHUB_CALLBACK_URL=https://your-domain.example/api/auth/oauth/github/callback
```

The GitHub OAuth flow creates local users with `gh_`-prefixed usernames and assigns the `user` role by default.

## Hugging Face OAuth

Configure:

```env
HUGGINGFACE_CLIENT_ID=...
HUGGINGFACE_CLIENT_SECRET=...
HUGGINGFACE_CALLBACK_URL=https://your-domain.example/api/auth/oauth/huggingface/callback
```

The Hugging Face OAuth flow creates local users with `hf_`-prefixed usernames and assigns the `user` role by default.

Both OAuth providers use a cryptographically random `state` value bound to a
short-lived HttpOnly, SameSite cookie. The callback rejects missing or mismatched
state. After a successful callback, the new session crosses back to the
interface in a 60-second HttpOnly hand-off cookie. The server's own interface
exchanges it for a session cookie. A separately hosted interface on an origin
named exactly in `CORS_ORIGIN` or `BASE_URL` can exchange it for a bearer
token when bearer sessions are enabled. The session credential stays out of
callback URLs, browser history and referrer headers.

## Redirects and CORS

Set `BASE_URL` for callback defaults. Set `CORS_ORIGIN` only when a browser
page on another origin must reach the API. After a provider sign-in the
browser returns to the first origin named in `CORS_ORIGIN`, else to
`BASE_URL`, else to the server's own address:

```env
BASE_URL=https://your-domain.example
CORS_ORIGIN=https://your-domain.example
```

Two questions are kept apart:

- **Who may read responses.** The server's own origin, every origin listed
  in `CORS_ORIGIN`, any origin when the list contains `*`, and
  private-network origins in Docker and development modes.
- **Who may act as the signed-in person.** Only the server's own origin and
  origins named exactly in `CORS_ORIGIN` or `BASE_URL`. `*`, network ranges
  and `null` never qualify, so widening who can read never widens who can use
  the session cookie. When a request arrived over HTTPS, or a proxy says it
  did, the plain-HTTP address of the same host is not the server's own
  origin, for the cookie and for WebSockets alike.

An opaque browser origin (`Origin: null`) can read only when `CORS_ORIGIN`
includes `null` or `*`. For that request the server returns
`Access-Control-Allow-Origin: *` without credentials and varies the response
by origin. Every other origin still needs to pass its own check.

A production server with no `CORS_ORIGIN` names no foreign origin at all: the
interface it serves is its own origin and needs no entry. Development keeps
the usual local dev-server origins:

```env
CORS_ORIGIN=http://localhost:5173,http://127.0.0.1:5173
```

A browser page may open a WebSocket only from the host the request was
addressed to, or from an origin named in `CORS_ORIGIN` or `BASE_URL`. A
connection without an `Origin` header is not a browser page and is judged by
its one-use ticket alone. Development mode also accepts local and
private-network origins.

Files that people upload (knowledge documents, note and channel attachments,
gallery media) are served with
`Content-Security-Policy: default-src 'none'; sandbox` and
`X-Content-Type-Options: nosniff`, and note and channel
attachments are sent as downloads. An uploaded HTML or SVG file therefore
cannot run script on the application's origin.

## Demo Mode

Demo mode is a frontend preview mode. It pre-fills disabled demo credentials and uses mock API responses. It is not a production authentication mode.

## Security Checklist

- Set `JWT_SECRET` to at least 32 random characters, or on a single server
  leave it unset and protect the data directory, which then holds the secret.
- Register a passkey on accounts that sign in through GitHub or Hugging
  Face, so that confirming an identity asks for something the server checks.
- Serve the interface from the API's own origin, over HTTPS, so sessions
  live in an `HttpOnly` cookie tied to the browser.
- Set `SESSION_BEARER_MODE=off` when nobody uses a native client.
- Keep `SESSION_IDLE_TIMEOUT` on, and `JWT_EXPIRES_IN` as short as people can
  work with.
- Keep identity confirmation required, and give accounts that sign in through
  GitHub or Hugging Face a passkey.
- Replace API keys marked "never expires" with expiring ones.
- Name foreign origins exactly in `CORS_ORIGIN`; avoid `*` on a server that
  can be reached from other networks.
- Keep `DATA_DIR` on persistent, access-controlled storage.
- Back up `ENCRYPTION_KEY` with the database.
- Configure Turnstile for public signup.
- Use HTTPS for public deployments.
- Restrict provider API keys to the minimum scope needed.
- Keep OAuth callback URLs exact.
- Grant Work access (administrator accounts, or the open-to-all-users mode)
  only to people trusted to operate the backend's container runtime.

## Weaknesses Fixed After 0.46.3

Each weakness below is closed in the release that follows 0.46.3. Severity is
the project's own assessment. Unless an entry says otherwise, upgrading is the
whole remedy and no data was changed by the weakness itself.

### Sessions

- **The session token could be read by script in the page.** The web
  interface kept the session token in the browser's local storage. Any script
  that ran in the page, through a flaw in rendered content or a browser
  extension, could copy it and use the account from anywhere until the token
  expired. _Affected:_ every release up to 0.46.3. _Severity:_ high.
  _Operators:_ upgrade, and serve the interface from the API's own origin so
  the session becomes an `HttpOnly` cookie. Existing browser sessions move
  over by themselves. Where a copied token is suspected, use "Sign out other
  sessions" or change `JWT_SECRET`.
- **A provider sign-in handed the page a token, to any page that asked.**
  After a GitHub, Hugging Face or OpenID Connect sign-in, the hand-off cookie
  was traded for a token returned in the response body, and the trade did not
  check which origin asked. _Affected:_ 0.19.0 to 0.46.3. _Severity:_ medium.
  _Operators:_ upgrade.
- **Sessions had no idle limit and no upper bound.** A session lasted until
  its token expired, used or not, and `JWT_EXPIRES_IN` accepted any length
  (`999y` made sessions permanent) while a value that could not be read was
  ignored silently. _Affected:_ every release up to 0.46.3. _Severity:_
  medium. _Operators:_ review `JWT_EXPIRES_IN`, now at most `90d`, and
  `SESSION_IDLE_TIMEOUT`, now `3d` unless set.
- **A new password did not end existing sessions.** Someone who already held
  a session kept it after the account's password was changed. _Affected:_
  every release up to 0.46.3. _Severity:_ medium. _Operators:_ for an account
  whose password was changed because of a suspected compromise, also revoke
  its sessions once.
- **A signed-out session could still read the profile.** `GET /api/auth/me`
  and `GET /api/auth/verify` checked the token's signature but not the
  session record, so a revoked session's token still returned the username,
  e-mail address and role until it expired. _Affected:_ 0.23.0 to 0.46.3.
  _Severity:_ low.
- **Tokens without a session record stayed valid.** A token issued before
  0.23.0 named no server-side session, could not be revoked on its own, and
  was still accepted; an unused helper in the code could mint such tokens.
  _Affected:_ 0.23.0 to 0.46.3. _Severity:_ low. _Operators:_ nothing, unless
  `JWT_EXPIRES_IN` was set to many months before 0.23.0; a browser still
  holding such a token signs in again.
- **The session token did not name its signing algorithm.** Verification
  accepted whatever HMAC variant the token claimed. It could not be exploited
  without the secret; the algorithm is now fixed on both sides. _Affected:_
  every release up to 0.46.3. _Severity:_ low.
- **A weak signing secret was accepted.** `JWT_SECRET` could be of any
  length, and the value shown in the example configuration worked. A short
  secret was only reported in the log. Anyone holding one signed credential
  can find such a secret by trying candidates offline, and anyone can read
  the example; with the secret they can forge what it protects. _Affected:_
  every release up to 0.46.3. _Severity:_ high where such a secret is in use,
  none elsewhere. _Operators:_ a server whose `JWT_SECRET` is shorter than 32
  characters, or begins with `your-` or `replace-with-`, no longer starts.
  Set a long random value, or remove the setting to have one generated and
  kept in the data directory. Either signs everyone out once.
- **Without `JWT_SECRET`, every restart ended every session.** The server
  generated a new secret each time it started. It is now generated once and
  kept in the data directory. _Affected:_ every release up to 0.46.3.
  _Severity:_ none; an availability limit. _Operators:_ include the data
  directory's `.jwt_secret` in whatever protects the rest of that directory.

### Sensitive actions and API keys

- **Sensitive account actions needed only a live session.** Creating an API
  key, enrolling an authenticator app, registering a passkey, administering
  users, changing the two-factor policy and reading the encryption key during
  first-time setup asked for nothing more than a session. A stolen session or
  an unattended device could create access that outlived the session.
  _Affected:_ every release up to 0.46.3 (API keys from 0.23.0, authenticator
  apps and passkeys from 0.27.0). _Severity:_ high. _Operators:_ upgrade;
  review API keys, passkeys and administrator accounts created recently that
  nobody recognises.
- **API keys never expired unless asked to.** _Affected:_ 0.23.0 to 0.46.3.
  _Severity:_ medium. _Operators:_ replace keys marked "never expires".
- **An admin-scoped API key could reach the account routes.** Session
  management and the other account routes under `/api/auth` are closed to
  every API key. The check compared the request path as the client wrote it,
  while the server routes without regard to letter case and accepts a full URL
  on the request line. A key holding the `admin` scope could therefore reach
  those routes by writing `/API/auth/...` or by sending an absolute-form
  request, and act there as its owner: list and end sessions, list and revoke
  API keys, and use the other account routes that asked for nothing more than
  a signed-in caller. The check now judges the path the server routes by, a
  mapped prefix covers its own route family only, and a request whose routed
  path is unknown is refused. Keys without the `admin` scope were not
  affected, because a path that matched no mapping already needed that scope.
  _Affected:_ 0.23.0 to 0.46.3. _Severity:_ medium. _Operators:_ upgrade;
  where an admin-scoped key may have been exposed, revoke it and review that
  account's sessions, API keys, passkeys and authenticator apps.
- **An API key was accepted without its scope check on some routes.** Routes
  that also answer without authentication identified the caller from an API
  key without checking the key's scopes or counting its rate limit.
  _Affected:_ 0.23.0 to 0.46.3. _Severity:_ low.
- **API key rate limiting failed open.** When the shared counter could not be
  reached, requests were let through uncounted. They are now refused with
  `503`. _Affected:_ 0.23.0 to 0.46.3. _Severity:_ low.
- **An unreadable two-factor policy counted as "optional".** If the saved
  policy could not be read, sign-in continued as though no second factor was
  required. _Affected:_ 0.27.0 to 0.46.3. _Severity:_ medium.
- **User administration was missing from the audit log.** Creating, changing,
  approving and deleting users left no audit record although this page said
  they did. _Affected:_ 0.23.0 to 0.46.3. _Severity:_ low. _Operators:_ the
  log has no such entries from before the upgrade.
- **Sign-in timing revealed whether a username exists.** An unknown username
  was refused faster than a wrong password. _Affected:_ every release up to
  0.46.3. _Severity:_ low.
- **Sign-in attempts were limited per address only.** Password guesses
  against one account were unlimited when they came from many addresses. Each
  account now has its own limit, counted from all addresses together.
  _Affected:_ every release up to 0.46.3. _Severity:_ medium.
- **The Ollama gateway address was shown to every account.**
  `GET /api/ollama/settings` returned the address, which can be an internal
  one, to any signed-in account. It answers administrators only.
  _Affected:_ 0.31.0 to 0.46.3. _Severity:_ low.
- **The number of accounts was public.** `GET /api/auth/system-info` told
  anyone how many accounts exist. Only administrators are told now; everyone
  else learns whether there is one. _Affected:_ every release up to 0.46.3.
  _Severity:_ low.

### Origins and content

- **Uploaded files ran as pages of the application.** Knowledge documents and
  note and channel attachments were served with the content type chosen by
  the uploader and no sandbox. A member could upload an HTML or SVG file that
  ran script in the browser of whoever opened it, with that person's access.
  _Affected:_ every release up to 0.46.3 (note attachments from 0.19.0,
  channel attachments from 0.26.0). _Severity:_ high on an instance with more
  than one account. _Operators:_ upgrade; no stored file needs changing.
- **Browser credentials were offered to every allowed origin.** The CORS
  answer allowed credentials for any origin that was allowed to read,
  including private-network origins in Docker mode and the development
  origins that remained allowed in production. _Affected:_ 0.6.1 to 0.46.3.
  _Severity:_ low, because those releases kept no session in a cookie.
  _Operators:_ list in `CORS_ORIGIN` only the origins that host the
  interface.
- **A WebSocket could be opened from any origin when none was configured.**
  With neither `CORS_ORIGIN` nor `BASE_URL` set, the default, every `Origin`
  was accepted. A one-use ticket was still required. _Affected:_ 0.18.0 to
  0.46.3. _Severity:_ low.
- **An artifact title written by a model was parsed as HTML.** A title such
  as an image tag with an error handler ran script where no content security
  policy header applies: the development server and the desktop app's bundled
  interface. _Affected:_ every release up to 0.46.3. _Severity:_ medium for
  those two, none behind the production server's policy.
- **An avatar could be a remote address.** The avatar was stored as given, so
  an account could make every viewer's browser, administrators included,
  fetch an address of its choosing. Only embedded PNG, JPEG, WebP or GIF
  images are accepted now, and a remote address stored earlier is no longer
  sent to anyone: such an account shows its initials until a new image is
  uploaded. _Affected:_ 0.8.6 to 0.46.3. _Severity:_ low.
- **A preview of generated content could read the clipboard.** Previews were
  offered the browser's permission to read the clipboard. A browser that keeps
  that permission per site asks once, in the application's name. After one
  "Allow", every later preview could read whatever was copied last once the
  person clicked inside it, and send it away in the address of a window it
  opened. Previews are no longer offered the permission, and the server
  refuses it in its own response, so a page from an earlier release that is
  still open in a tab cannot hand it over either. Pasting with the keyboard
  works as before. _Affected:_ 0.11.0 to 0.46.3. _Severity:_ low; it needed an
  earlier "Allow" and a click inside the preview. _Operators:_ upgrade. Anyone
  who allowed clipboard access for the site can withdraw it in the browser's
  site settings.

### Known limits

- GitHub and Hugging Face cannot tell the server that a person has just
  authenticated. For an account that signs in through them and has no
  passkey, signing in again is the only confirmation there is, and a browser
  that is still signed in at the provider passes it without anyone being
  asked. Register a passkey on such accounts: from then on the passkey is the
  only confirmation accepted.
- A preview of generated content can open a new window after a click inside
  it, at an address the content chooses, and that address can carry what the
  content holds. This is what lets a link in a preview work. The browser
  blocks such a window when nobody clicked. A preview has no access to the
  session, the application's storage or its pages.

## Related Docs

- [Single Sign-On](./SINGLE_SIGN_ON)
- [Work: Isolated Workspaces](./WORKSPACES)
- [Environment Variables](./ENVIRONMENT_VARIABLES)
- [Database Encryption](./DATABASE_ENCRYPTION)
- [Demo Mode](./DEMO_MODE)
