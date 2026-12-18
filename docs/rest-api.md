# REST API Reference

Servio ships a small, stable, versioned REST API for integrations, scripts, and
automation. It is a separate surface from the app's internal Server Actions (which
power the UI): the REST API is authenticated with **Bearer API tokens**, returns a
consistent JSON envelope, and lives under `/api/v1`.

The implementation is in [`app/api/v1/`](../app/api/v1); shared auth/envelope/pagination
helpers are in [`lib/api.ts`](../lib/api.ts); token minting/revocation is in
[`lib/actions/tokens.ts`](../lib/actions/tokens.ts).

See also: [data-model.md](./data-model.md) for entity/enum definitions and
[configuration.md](./configuration.md) for environment variables (e.g. `API_CORS_ORIGIN`).

---

## 🔑 Authentication

All `/api/v1` endpoints (except the index and the OpenAPI spec) require a Bearer token:

```
Authorization: Bearer <token>
```

The token is a **personal access token** (below) or, when configured, an
[OIDC access token](#oidc-access-tokens) of the identity provider the web sign-in uses.

### Creating a token

Tokens are **personal access tokens** (PATs) tied to a user. Create them in the app:

1. Sign in as an admin and open **Settings › API Tokens** (route
   `app/(console)/settings/api/page.tsx`,
   URL `/settings/api`). The page is gated by `requireRole("ADMIN")`.
2. Enter a name, the **owner** (default: you) and optionally an **expiry date**,
   then choose the **scopes**: a preset (read only, full write, admin) or
   **Custom** with an access level per resource (see [Scopes](#scopes)), and click
   **Generate token**.
3. **Copy the token immediately** — the full value is shown exactly once. Only a
   short prefix and a bcrypt hash are stored, so it cannot be recovered later.

Under the hood ([`createApiToken`](../lib/actions/tokens.ts)):

| Property | Value |
| --- | --- |
| Raw token format | `servio_pat_` + `nanoid(32)` |
| Stored `prefix` | first **18** chars of the raw token (`raw.slice(0, 18)`) |
| Stored `tokenHash` | `bcrypt.hash(raw, 10)` — the raw token is never persisted |
| Owner | the account picked as owner (`userId`), default the creating admin; must be active |
| Scopes | a preset or a custom selection (see [Scopes](#scopes)), normalised and stored as a comma-separated string; `admin`, `import:write` and `kb:publish` only for an ADMIN owner |
| Expiry | optional date: valid through the end of that day (UTC), at most 3650 days ahead; empty = never expires |

**Tokens for service accounts.** A token acts as its owner, with the owner's
role, so an integration should get its own account (e.g. an AGENT user for a
monitoring integration) and a token issued to it by an admin, instead of a token
of a person. The table lists every token with its owner and expiry; an expired
token is marked and refused like a revoked one. Creating a token for someone
else is audited with the owner, the scopes and the expiry (`ApiToken`, "Created API
token … for … with scopes …"; `meta.scopes` lists them). The rules are in
[`lib/token-rules.ts`](../lib/token-rules.ts).

### How verification works

[`authenticateApi`](../lib/api.ts) parses `Authorization: Bearer <token>`, then:

1. Looks up the non-revoked token whose `prefix` equals the first 18 chars of the
   presented token. On a prefix miss it **fails immediately** — a constant-work
   `bcrypt.compare` against a dummy hash keeps timing uniform, and it no longer
   scans every token (that O(N) bcrypt fallback was removed to prevent CPU-DoS).
2. Skips any token past its `expiresAt`.
3. Confirms the candidate with `bcrypt.compare(raw, tokenHash)`.
4. Loads the owning user and **rejects the request if the user is missing or
   `isActive === false`** (a deactivated owner disables their tokens).
5. Stamps `lastUsedAt` and returns the principal (`tokenId`, `userId`, `scopes`, `role`,
   `authMethod: "pat"`).

### OIDC access tokens

Optionally the API also accepts **access tokens of the OIDC identity provider**.
This lets a trusted gateway act on behalf of a signed-in user: it exchanges the
user's token at the IdP for one addressed to Servio (OAuth 2.0 Token Exchange,
RFC 8693) and calls the API as that user, with that user's permissions and
attribution, without a PAT per user. The code is in
[`lib/api-oidc.ts`](../lib/api-oidc.ts) (verification) and
[`lib/api.ts`](../lib/api.ts) (account mapping).

**Configuration.** Off unless `AUTH_OIDC_API_AUDIENCE` is set (see
[configuration.md](configuration.md)):

| Variable | Meaning |
| --- | --- |
| `AUTH_OIDC_API_AUDIENCE` | The audience a token must carry in `aud`, e.g. a client `servio-api` at the IdP |
| `AUTH_OIDC_API_ISSUER` | The trusted issuer, exactly as the IdP writes `iss`; default `AUTH_OIDC_ISSUER` |

A misconfiguration (audience without any issuer, an issuer that is no URL) is
logged once and leaves the feature off.

**Telling the two apart.** A Bearer value with three base64url segments that does
not start with `servio_pat_` is treated as a JWT while the feature is on. Every
other value, and every value while the feature is off, takes the PAT path
unchanged, so a JWT is then refused like any unknown token.

**Verification** (all must hold):

| Check | Rule |
| --- | --- |
| Signature | against the issuer's JWKS, found via `<issuer>/.well-known/openid-configuration` (whose `issuer` must equal the configured one). The keys are cached and refetched when a token names an unknown `kid` |
| Algorithm | `RS256`, `ES256` or `PS256` only; `none` and the shared-secret `HS*` are refused |
| `iss` | equals the configured issuer exactly |
| `aud` | contains `AUTH_OIDC_API_AUDIENCE` |
| `exp`, `nbf`, `iat` | `exp` required; 30 s leeway; an `iat` in the future is refused |
| `sub` | required |
| Token type | an access token: a `typ` claim, when present, must be `Bearer` (ID and refresh tokens carry `ID`/`Refresh`); a header `typ`, when present, must be `JWT` or `at+jwt`. A token addressed only to the web sign-in's client (`AUTH_OIDC_ID`) must be marked as an access token by one of the two |

**Account mapping.** The token acts as an **existing** Servio account; the API
never creates one:

1. The account the web sign-in linked to the token's `sub` (provider `oidc`). Only
   when the API trusts the sign-in's issuer, as another issuer's `sub` means
   someone else.
2. Otherwise the account whose email equals the token's `email`, only when the
   token says `email_verified: true` and the account has no SSO identity of its
   own (such an account belongs to that identity's `sub`).

No account, or a deactivated one, is a `401`.

**Rights.** The request runs with the account's role, through the same checks as
any other API request (actor scoping below, DB-truth role checks of the console
actions). An OIDC token holds every scope a PAT of that account could hold at
most: `read` and `write`, plus `admin` for an ADMIN. PAT scopes are a property of
the stored token; an OIDC token has no such record, so its rights are the role's.

**Attribution.** Changes are recorded as made by that account, like any API
request. The principal carries `authMethod: "oidc_token"` and `tokenId: null`.

**Errors.** A refused OIDC token gets `401` with
`WWW-Authenticate: Bearer error="invalid_token"` and one short message: expired,
not valid for this API, or no active Servio account. Details stay in the server
log.

```bash
curl -H "Authorization: Bearer $ACCESS_TOKEN" https://servio.example.com/api/v1/tickets
```

### Scopes

A token carries **resource scopes**, **legacy scopes**, or both. The catalog and
every rule below live in [`lib/api-scopes.ts`](../lib/api-scopes.ts); the API index
(`GET /api/v1`) lists the scopes and the [OpenAPI spec](#openapi-spec) names the
scope of every operation.

**Resource scopes** grant one resource, derived from the route groups. A resource
`write` also grants that resource's `read`.

| Scope | Endpoints |
| --- | --- |
| `tickets:read` / `tickets:write` | `/tickets/**`: tickets, comments, attachments, lookup and resolve by external reference |
| `recurring:read` / `recurring:write` | `/recurring-tickets/**` |
| `problems:read` / `problems:write` | `/problems/**`: problems, transitions, comments, attachments |
| `changes:read` / `changes:write` | `/changes/**`: changes, transitions, approvals, comments, attachments |
| `cmdb:read` / `cmdb:write` | `/assets/**` (incl. relations, attachments), `/services`, `/licenses/**` (incl. seats, attachments), `/vendors/**`, `/contracts/**` |
| `kb:read` / `kb:write` | `/articles/**` |
| `kb:publish` | setting `status` on `PUT /articles/ref/{ref}` (publish or retire without the review). Privileged: includes `kb:write` and `kb:read`; ADMIN owners only |
| `catalog:read` / `catalog:write` | `/categories/**`, `/catalog-items/**`, `/change-templates/**` (standard templates are pre-approved changes, so they sit here and not under `changes`) |
| `sla:read` / `sla:write` | `/slas/**` and `/business-calendars/**` (SLA targets, working hours and holidays); writes need a MANAGER or ADMIN owner |
| `directory:read` | `/groups`, `/groups/{id}`, `/users` and `/users/{id}` (lookups) |
| `directory:write` | `PATCH /users/{id}` (secondary email addresses and account type; the owner must be an ADMIN), creating, editing and deleting groups (`POST /groups`, `PATCH` / `DELETE /groups/{id}`, `PUT /groups/ref/{ref}`) and group membership (`POST /groups/{id}/members`, `DELETE /groups/{id}/members/{userId}`); group writes need a MANAGER or ADMIN owner. Not privileged: the legacy `write` covers it |
| `system:read` | `/system/**`: operational status for monitoring (the built-in backup), read only |
| `import:write` | `/import/**` and the history fields of uploads. Privileged: ADMIN owners only |

**Legacy scopes** keep exactly the rights they always had, so existing tokens work
unchanged:

| Scope | Grants |
| --- | --- |
| `read` | every `*:read` |
| `write` | every `*:write` except the privileged `import:write` and `kb:publish` |
| `admin` | everything, incl. `import:write` and `kb:publish` |

The UI ([`token-scope-picker.tsx`](../components/settings/token-scope-picker.tsx))
offers the presets **Read only** (`read`), **Full write** (`read,write`) and
**Admin** (`read,write,admin`), or **Custom**: per resource *no access*, *read* or
*read & write*; the knowledge base adds *read, write & publish*. [`tokenScopes`](../lib/token-rules.ts) normalises a custom selection
(known scopes only, catalog order, no scope another one already grants, at least
one). A token owner that is not an ADMIN cannot hold `admin`, `import:write` or `kb:publish`.

The link between a ticket and a problem or assets lives on the ticket, so a `tickets:write`
token can set `problem_id` and `asset_ids` on tickets without any `problems:*` or `cmdb:*` scope.

Example: a monitoring integration that opens and resolves tickets needs only
`tickets:write`. It cannot create changes, edit the CMDB or the knowledge base.

**Enforcement.** Every handler declares the resource scope it needs:
`guard(req, "tickets:write")` (or `agentGuard`, which also requires an agent
owner). The guard applies the rate limit (`429`), returns `401` for an invalid
token and `403` when the token lacks the scope; the error carries
`details.required_scope`. [`tests/unit/api-route-scopes.test.ts`](../tests/unit/api-route-scopes.test.ts)
enumerates every `/api/v1` route handler and asserts it is refused without scopes
with exactly the scope [`requiredScope`](../lib/api-scopes.ts) names for its path
and method (the route group's resource; `read` for `GET`, `write` otherwise), that
it passes with only that scope, and that the OpenAPI spec documents it. A new route
group fails the test until it is added to `RESOURCE_BY_SEGMENT`.

### Actor scoping (agent vs. user)

Authorization also depends on the **role of the token owner**, not just the scope
([`principalIsAgent`](../lib/api.ts)): `AGENT`, `MANAGER`, and `ADMIN` are "agents"
and may act org-wide; a plain `USER` is scoped to their own objects.

| Owner role | Ticket reads | Ticket create | Ticket update |
| --- | --- | --- | --- |
| Agent (`AGENT`/`MANAGER`/`ADMIN`) | all tickets | may set `requesterId`, `status`, `assigneeId`, etc.; `source` forced to `API` | allowed |
| User (`USER`) | only tickets they requested | files as **themselves only** (server-controlled fields ignored, defaults applied) | **not allowed** — returns `404` |

To avoid leaking existence, a non-agent requesting a ticket they don't own gets
`404`, not `403`. **Assets and Services are agent-only**: a non-agent (`USER`) token
gets `403` on every `/assets` and `/services` request — the CMDB and catalog are
agent data and cannot be enumerated by a plain user token. The same holds for
**changes, problems and the lookups** (`/categories`, `/groups`, `/users`).
Ticket comments follow the ticket rule: a `USER` token reads the public replies of
its own tickets and cannot write.

When an agent sets `assigneeId` on ticket create/update, the assignee is validated
(must be an active `AGENT` who — if the ticket has a group — belongs to that group);
an invalid assignee returns `422`, not a `500`.

### Revoking a token

Revoke from the same **Settings › API Tokens** page. [`revokeApiToken`](../lib/actions/tokens.ts)
sets `revoked = true`. Only admins manage tokens, and they may revoke any, also
one issued to a service account. Revoked tokens are excluded from authentication
immediately.

---

## Base URL & versioning

| | |
| --- | --- |
| Base path | `/api/v1` |
| Current version | `1.0.0` (see `GET /api/v1`) |
| Content type | `application/json` (uploads: `multipart/form-data`; downloads: the file's own type) |
| Runtime | Node.js (`runtime = "nodejs"`); list/detail routes are `dynamic = "force-dynamic"` |
| CORS | Default **closed**: no `Access-Control-*` headers are emitted unless `API_CORS_ORIGIN` is set to an explicit origin (never `*`); when set, methods `GET, POST, PUT, PATCH, DELETE, OPTIONS`, allowed headers `Authorization, Content-Type`. Every route except `/openapi` implements `OPTIONS` (preflight → `204`). `GET /openapi` is the exception: it always sends `Access-Control-Allow-Origin: *`. |
| Session | `/api/v1` is a public path in the session middleware ([`lib/route-guard.ts`](../lib/route-guard.ts)), so it never needs a cookie; only the Bearer token authenticates. |

Because these are Bearer-token endpoints, they do not rely on cookies.

---

## Response envelope

Success responses wrap the payload in a `data` key. List endpoints add a `meta`
object with pagination info ([`ok`](../lib/api.ts) / [`pageMeta`](../lib/api.ts)):

```json
{
  "data": [ /* ... resources ... */ ],
  "meta": { "page": 1, "per_page": 25, "total": 137, "total_pages": 6 }
}
```

Single-resource responses omit `meta`:

```json
{ "data": { "id": 42, "ref": "INC-0042", "title": "Laptop won't boot" } }
```

Errors use a single `error` object ([`apiError`](../lib/api.ts)); `details` is present
only for validation failures:

```json
{ "error": { "message": "Validation failed", "details": { "title": ["Too small: ..."] } } }
```

### Status codes

| Code | When |
| --- | --- |
| `200` | Successful `GET` / `PATCH` |
| `201` | Resource created (`POST`) |
| `204` | `OPTIONS` preflight |
| `400` | Malformed JSON body (`POST` / `PATCH`) |
| `401` | Missing or invalid token (a refused [OIDC access token](#oidc-access-tokens) also gets `WWW-Authenticate: Bearer error="invalid_token"`) |
| `403` | Token lacks the required scope (`details.required_scope` names it), or is a non-agent hitting an agent-only resource (`/assets`, `/services`) |
| `404` | Resource not found (or hidden from a non-agent); a non-numeric ticket id is also `404` |
| `409` | A closed or cancelled ticket refusing a new file; illegal ticket status transition, a merged ticket (only `CANCELLED` is allowed), or a request awaiting approval (only cancelling is allowed) |
| `413` | Upload larger than `MAX_UPLOAD_MB` (or cut short by the server's request body limit, see [Attachments](#attachments)) |
| `415` | Upload not `multipart/form-data`, or a file type / extension / content not on the allow-list |
| `422` | Zod validation failed, or an invalid `assigneeId` (`details` holds field errors) |
| `429` | Rate limit exceeded — a `Retry-After` header is returned |
| `503` | Maintenance mode is active: the middleware answers every `/api/*` request except `/api/auth` and `/api/maintenance` with `{ "error": "maintenance", "endsAt": … }` and a `Retry-After` header. Bearer clients carry no admin session, so they are refused until the window ends ([`proxy.ts`](../proxy.ts), [`lib/maintenance-rules.ts`](../lib/maintenance-rules.ts)) |

The API is rate-limited per token (falling back to client IP) with an in-memory
sliding window ([`lib/rate-limit.ts`](../lib/rate-limit.ts)). The key is the first 18
characters of the presented token (for an OIDC access token, whose first characters
are the same for every token, a SHA-256 digest of the whole token), or the client IP (`X-Forwarded-For`, then
`X-Real-IP`) when no Bearer header is sent; it is checked before the token is
verified, on every guarded route (not on `/` or `/openapi`). The default is `120`
requests per `60000` ms. A `429` carries `Retry-After` (seconds) and the body
`{ "error": { "message": "Rate limit exceeded. Slow down and retry later." } }`. Limits
are per-process and env-tunable (`API_RATE_LIMIT`, `API_RATE_WINDOW_MS`) — see the
multi-instance caveat in [deployment.md](./deployment.md). Login is separately throttled with failed-attempt
lockout + backoff. Token creation/revocation is **ADMIN-only**.

---

## Pagination, filtering & sorting

Pagination applies to every list endpoint except `GET /services`, `/services/{id}/impact`, `/assets/{id}/services`, `/categories`, `/groups` and `/assets/{id}/relations` (those return everything) via
[`paginate`](../lib/api.ts):

| Param | Default | Bounds |
| --- | --- | --- |
| `page` | `1` | `>= 1` |
| `per_page` | `25` | `1`–`100` (clamped) |

**Filtering** is per-endpoint (only the params below exist — anything else is ignored):

| Endpoint | Filters |
| --- | --- |
| `GET /tickets` | `status` (exact, or the special value `open` → any open status), `priority`, `type`, `q` (substring match on `title`); exact: `import_ref`, `external_ref` (every ticket that carried the key, open or resolved), `catalog_item_ref` (tickets ordered from the catalog item with that `import_ref`) |
| `GET /assets` | `type`, `status`, `q` (substring match across `name`, `assetTag`, `serial`); exact: `serial`, `asset_tag`, `ip_address`, `mac_address`, `import_ref`, `owner_id`, `group_id`, `updated_since` |
| `GET /services` | `q` (substring match on `name` or `code`); exact: `status`, `criticality`, `code`, `import_ref` |

**Sorting is fixed** (not client-configurable): tickets by `updatedAt` descending,
assets by `name` ascending, services by `name` ascending.

---

## Endpoint reference

Paths are relative to `/api/v1`. "Scope" is the resource scope required by the
handler (`read` / `write` of the resource named in the row, see [Scopes](#scopes));
the legacy `read` / `write` / `admin` scopes satisfy them as described there.

| Method | Path | Description | Scope |
| --- | --- | --- | --- |
| `GET` | `/` | API index: name, version, and resource links. **No auth.** | — |
| `GET` | `/openapi` | OpenAPI 3.1 spec (JSON) — see [OpenAPI spec](#openapi-spec). **No auth.** | — |
| `GET` | `/health` | Liveness, maintenance mode and (with a token) the running version — see [Health](#health). **No auth needed**, also during maintenance. | any token for `version` |
| `GET` | `/tickets` | List tickets (paginated, filterable). Non-agents see only their own. | `tickets:read` |
| `POST` | `/tickets` | Create a ticket (`source = API`). | `tickets:write` |
| `GET` | `/tickets/{id}` | Get one ticket by numeric id. | `tickets:read` |
| `PATCH` | `/tickets/{id}` | Update a ticket (agents only). Enforces status-transition rules + SLA clock. | `tickets:write` |
| `GET` | `/tickets/ref/{ref}` | The ticket carrying an external reference: the open one, else the most recent (see [Monitoring dedup](#monitoring-dedup-external-reference)). | `tickets:read` |
| `POST` | `/tickets/ref/{ref}/resolve` | Resolve the open ticket carrying an external reference (monitoring recovery). Agent tokens only. | `tickets:write` |
| `GET` | `/assets` | List assets (paginated, filterable). Agent tokens only. | `cmdb:read` |
| `POST` | `/assets` | Create an asset. Agent tokens only. | `cmdb:write` |
| `GET` | `/assets/{id}` | Get one asset by id (cuid string). Agent tokens only. | `cmdb:read` |
| `PATCH` | `/assets/{id}` | Update any asset field. Agent tokens only. | `cmdb:write` |
| `GET` / `PUT` | `/assets/ref/{ref}` | Read / upsert an asset by its origin reference (for syncs). | `cmdb:read` / `cmdb:write` |
| `GET` | `/assets/{id}/services` | The services an outage of the asset hits (direct and transitive). | `cmdb:read` |
| `GET` / `POST` | `/assets/{id}/relations` | List / add dependency edges. | `cmdb:read` / `cmdb:write` |
| `DELETE` | `/assets/{id}/relations/{relation_id}` | Remove an edge. | `cmdb:write` |
| `GET` / `POST` | `/vendors` | List / create vendors (writes: MANAGER+). | `cmdb:read` / `cmdb:write` |
| `GET` / `PATCH` / `DELETE` | `/vendors/{id}` | Get / edit / delete a vendor. | `cmdb:read` / `cmdb:write` |
| `GET` / `PUT` | `/vendors/ref/{ref}` | Get / upsert a vendor by its origin reference. | `cmdb:read` / `cmdb:write` |
| `GET` / `POST` | `/contracts` | List / create vendor contracts (writes: MANAGER+). | `cmdb:read` / `cmdb:write` |
| `GET` / `PATCH` / `DELETE` | `/contracts/{id}` | Get / edit / delete a contract. | `cmdb:read` / `cmdb:write` |
| `GET` / `PUT` | `/contracts/ref/{ref}` | Get / upsert a contract by its origin reference. | `cmdb:read` / `cmdb:write` |
| `GET` / `POST` | `/catalog-items` | List / create service catalog items with their request forms (writes: MANAGER+). | `catalog:read` / `catalog:write` |
| `GET` / `PATCH` / `DELETE` | `/catalog-items/{id}` | Get / edit / delete a catalog item. | `catalog:read` / `catalog:write` |
| `GET` / `PUT` | `/catalog-items/ref/{ref}` | Get / upsert a catalog item by its origin reference. | `catalog:read` / `catalog:write` |
| `GET` / `POST` | `/change-templates` | List / create change templates (standard changes; writes: MANAGER+, HIGH-risk standard templates: ADMIN). A change is made from one with `template_id` / `template_ref` on `POST /changes`. | `catalog:read` / `catalog:write` |
| `GET` / `PATCH` / `DELETE` | `/change-templates/{id}` | Get / edit / delete a change template. | `catalog:read` / `catalog:write` |
| `GET` / `PUT` | `/change-templates/ref/{ref}` | Get / upsert a change template by its origin reference. | `catalog:read` / `catalog:write` |
| `GET` / `POST` | `/licenses` | List / create software licenses (writes: MANAGER+). | `cmdb:read` / `cmdb:write` |
| `GET` / `PATCH` | `/licenses/{id}` | Get / edit a license. | `cmdb:read` / `cmdb:write` |
| `POST` | `/licenses/{id}/assignments` | Assign a seat to an asset and/or user. | `cmdb:write` |
| `DELETE` | `/licenses/{id}/assignments/{assignment_id}` | Release a seat. | `cmdb:write` |
| `GET` / `POST` | `/recurring-tickets` | List / create recurring ticket schedules (writes: MANAGER+). | `recurring:read` / `recurring:write` |
| `GET` / `PATCH` / `DELETE` | `/recurring-tickets/{id}` | Get / edit, pause or resume / delete a schedule. | `recurring:read` / `recurring:write` |
| `GET` / `POST` | `/services` | List services (not paginated) / create one with its CIs and dependencies (MANAGER+). Agent tokens only. | `cmdb:read` / `cmdb:write` |
| `GET` / `PATCH` / `DELETE` | `/services/{id}` | Get (with `assets`, `depends_on`, `used_by`) / edit / delete a service (writes: MANAGER+; delete refused while referenced). | `cmdb:read` / `cmdb:write` |
| `GET` | `/services/{id}/impact` | The services that go down with this one. | `cmdb:read` |
| `GET` / `PUT` | `/services/ref/{ref}` | Get / upsert the service with this origin reference (MANAGER+, idempotent). | `cmdb:read` / `cmdb:write` |
| `GET` / `POST` | `/articles` | List (paginated, no bodies) / create knowledge articles. Agent tokens only. | `kb:read` / `kb:write` |
| `GET` / `PATCH` / `DELETE` | `/articles/{id}` | Get / edit / delete an article. | `kb:read` / `kb:write` |
| `POST` | `/articles/{id}/transitions` | Move an article along its lifecycle (publishing: MANAGER+, not the author). | `kb:write` |
| `GET` / `PUT` | `/articles/ref/{ref}` | Get / upsert the article with this origin reference (setting `status`: `kb:publish` scope + ADMIN). | `kb:read` / `kb:write` |
| `GET` | `/tickets/{id}/comments` | A ticket's thread (oldest first, paginated). Users: public replies of their own tickets. | `tickets:read` |
| `POST` | `/tickets/{id}/comments` | Add a reply or internal note (agents who may act on the ticket). | `tickets:write` |
| `GET` | `/changes` | List changes (paginated, filterable, full-text `q`). Agent tokens only. | `changes:read` |
| `POST` | `/changes` | Create a change (always `DRAFT`). Agent tokens only. | `changes:write` |
| `GET` | `/changes/{id}` | Get one change with approvals and affected CIs. | `changes:read` |
| `PATCH` | `/changes/{id}` | Edit fields, plans, window, problem link (not the status). | `changes:write` |
| `POST` | `/changes/{id}/transitions` | Move along the lifecycle, incl. submit for approval. | `changes:write` |
| `POST` | `/changes/{id}/approvals/{approval_id}` | Record a CAB decision. | `changes:write` |
| `GET`/`POST` | `/changes/{id}/comments` | List / add comments. | `changes:read` / `changes:write` |
| `GET` | `/problems` | List problems (paginated, filterable, full-text `q`). Agent tokens only. | `problems:read` |
| `POST` | `/problems` | Create a problem. Agent tokens only. | `problems:write` |
| `GET` | `/problems/{id}` | Get one problem with linked tickets and changes. | `problems:read` |
| `PATCH` | `/problems/{id}` | Edit fields, root cause, workaround, affected assets (`asset_ids`; not the status). | `problems:write` |
| `POST` | `/problems/{id}/transitions` | Move along the lifecycle. | `problems:write` |
| `GET`/`POST` | `/problems/{id}/comments` | List / add comments. | `problems:read` / `problems:write` |
| `GET` | `/categories` | Categories, to resolve a `category_id`. Agent tokens only. | `catalog:read` |
| `POST` | `/categories` | Create a category (MANAGER+). | `catalog:write` |
| `GET` / `PATCH` | `/categories/{id}` | Get / edit a category (edit: MANAGER+). | `catalog:read` / `catalog:write` |
| `DELETE` | `/categories/{id}` | Delete a category (MANAGER+); `409` while it is still referenced, see below. | `catalog:write` |
| `GET` / `POST` | `/slas` | List / create SLAs (writes: MANAGER+), see [SLAs and business calendars](#slas-and-business-calendars). | `sla:read` / `sla:write` |
| `GET` / `PATCH` / `DELETE` | `/slas/{id}` | Get / edit / delete an SLA (delete is a `409` while tickets or services use it). | `sla:read` / `sla:write` |
| `GET` / `PUT` | `/slas/ref/{ref}` | Get / create-or-update an SLA by origin reference (`import_ref`), MANAGER+. | `sla:read` / `sla:write` |
| `GET` / `POST` | `/business-calendars` | List / create business calendars with working hours and holidays (writes: MANAGER+). | `sla:read` / `sla:write` |
| `GET` / `PATCH` / `DELETE` | `/business-calendars/{id}` | Get / edit / delete a calendar (delete is a `409` while SLAs use it). | `sla:read` / `sla:write` |
| `GET` / `PUT` | `/business-calendars/ref/{ref}` | Get / create-or-update a calendar by origin reference, MANAGER+. | `sla:read` / `sla:write` |
| `POST` | `/business-calendars/{id}/holidays` | Add a manual holiday `{ "date": "YYYY-MM-DD", "name": "…" }` (idempotent per date), MANAGER+. | `sla:write` |
| `DELETE` | `/business-calendars/{id}/holidays/{holidayId}` | Remove a manual holiday (generated ones: `409`), MANAGER+. | `sla:write` |
| `GET` | `/groups` | Groups with member ids. Agent tokens only. | `directory:read` |
| `POST` | `/groups` | Create a group (MANAGER+), see [Groups](#groups). | `directory:write` |
| `GET` / `PATCH` / `DELETE` | `/groups/{id}` | One group with its members (`user_id`, `name`, `email`, `active`, `role`) / edit / delete (edit and delete: MANAGER+; delete is a `409` while the group is referenced). | `directory:read` / `directory:write` |
| `GET` / `PUT` | `/groups/ref/{ref}` | Get / create-or-update a group by origin reference (`import_ref`), MANAGER+. | `directory:read` / `directory:write` |
| `POST` | `/groups/{id}/members` | Add a user: body `{ "user_id": "…", "role"?: "MEMBER" \| "LEAD" }`. Idempotent: 201 when added, 200 (`meta.created` false, role unchanged) when already a member. MANAGER+ owner. | `directory:write` |
| `DELETE` | `/groups/{id}/members/{userId}` | Remove a user. Idempotent: 200 with `removed` false when they were not a member. MANAGER+ owner. | `directory:write` |
| `GET` | `/users` | User lookup, minimal fields (`q`, `role`, `active`). Agent tokens only. | `directory:read` |
| `GET` / `PATCH` | `/users/{id}` | Get one user / replace their secondary email addresses (edit: ADMIN owner). | `directory:read` / `directory:write` |
| `GET` | `/system/backups/latest` | Status of the built-in backup for monitoring: newest run, newest verified one, ages in seconds (see [Built-in backup](#built-in-backup)). Agent tokens only. | `system:read` |
| `GET` / `POST` | `/{entity}/{id}/attachments` | `entity` = `tickets`, `changes`, `problems`, `assets` or `licenses`: list a record's files (paginated) / upload one (`multipart/form-data`). See [Attachments](#attachments). | `<resource>:read` / `<resource>:write` of the parent (`assets`, `licenses`: `cmdb`) |
| `GET` / `DELETE` | `/{entity}/{id}/attachments/{attachment_id}` | Download the file (the raw bytes) / remove it and its stored blob. | `<resource>:read` / `<resource>:write` of the parent (`assets`, `licenses`: `cmdb`) |
| `POST` | `/import/tickets` | Import a historical ticket with its thread (see [History import](#history-import)). | `import:write` + ADMIN owner |
| `POST` | `/import/problems` | Import a historical problem with its thread. | `import:write` + ADMIN owner |
| `POST` | `/import/changes` | Import a historical change with its thread. | `import:write` + ADMIN owner |
| `PUT` | `/import/{tickets\|problems\|changes}/{import_ref}` | Create or bring an imported record up to date (update mode for re-runs, see [History import](#update-mode-for-re-runs)). | `import:write` + ADMIN owner |

There are no endpoints for releases yet. Whole records can be deleted for
articles, recurring ticket schedules, unreferenced services and the configuration
records MANAGER+ maintain (vendors, contracts, catalog items, change templates);
tickets, changes, problems and assets and licenses are not deleted through the API
(only their relations, license seats and attachments).

### Tickets

Ticket and asset request bodies were defined in `camelCase` (`assigneeId`) and
also accept the `snake_case` spelling used everywhere else (`assignee_id`): top-level
keys are translated before validation ([`lib/api-case.ts`](../lib/api-case.ts)).
Sending one field in both spellings with different values is a `422`.

Ticket `id` is a **numeric** id; the serializer also returns a human `ref`
(`INC-0001` / `REQ-0001`, from [`ticketRef`](../lib/constants.ts) and the ticket's
stored `prefix`). Field names in
the JSON payload are `snake_case` even though the DB columns are `camelCase` (see
[`_serializers.ts`](../app/api/v1/_serializers.ts)).

**Serialized ticket shape:**

```json
{
  "id": 42,
  "ref": "INC-0042",
  "title": "Laptop won't boot",
  "description": "…",
  "type": "INCIDENT",
  "status": "OPEN",
  "priority": "HIGH",
  "impact": "MEDIUM",
  "urgency": "MEDIUM",
  "source": "API",
  "requester": { "id": "…", "name": "Ada Lovelace", "email": "ada@servio.dev" },
  "assignee": null,
  "category_id": null,
  "service_id": null,
  "group_id": null,
  "catalog_item": null,
  "created_by": { "id": "…", "name": "Integration", "email": "integration@servio.dev", "service_account": true },
  "problem_id": null,
  "change_id": null,
  "import_ref": null,
  "external_ref": null,
  "external_ref_open": false,
  "due_at": null,
  "due_at_source": null,
  "sla_due_at": null,
  "resolved_at": null,
  "created_at": "2026-08-09T10:00:00.000Z",
  "updated_at": "2026-08-09T10:00:00.000Z"
}
```

`catalog_item` is read-only: for a ticket ordered from the service catalog (portal form or
assistant) it is `{ "id": "…", "name": "New laptop", "import_ref": "catalog:new-laptop" }`
(`import_ref` is `null` for an item without an origin key), for every other ticket `null`.
Use it instead of parsing the first description line, and `GET /tickets?catalog_item_ref=catalog:new-laptop`
to list the requests of one item.

`created_by` is read-only and set by the server: the account that created the ticket — the signed-in user for
`PORTAL`/`SABLE` tickets, the token owner for `API` tickets, the importing account for imports, the matched sender
for `EMAIL` tickets (an e-mail sender is not authenticated) and the schedule's actor for `RECURRING` ones.
It differs from `requester` when an agent filed the ticket on someone's behalf, so integrations can tell a request
a person made themselves (`source` PORTAL/SABLE and `created_by.id == requester.id`) from one filed for them.
`service_account` is `true` for non-human accounts. `null` means unknown: the creator was deleted, or the ticket
predates the field and has no creation record in the audit log.

**`POST /tickets` body** (validated by Zod; see enums in
[`lib/constants.ts`](../lib/constants.ts)):

| Field | Type | Default | Notes |
| --- | --- | --- | --- |
| `title` | string (min 3) | — | required |
| `description` | string | `""` | |
| `type` | `INCIDENT` \| `REQUEST` | `INCIDENT` | |
| `priority` | `LOW`\|`MEDIUM`\|`HIGH`\|`CRITICAL` | `MEDIUM` | |
| `impact` | `LOW`\|`MEDIUM`\|`HIGH` | `MEDIUM` | |
| `urgency` | `LOW`\|`MEDIUM`\|`HIGH` | `MEDIUM` | |
| `status` | ticket status enum — **open statuses only** | `NEW` | **agents only** |
| `requesterId` | string | caller | **agents only**; non-agents always file as themselves |
| `assigneeId`, `categoryId`, `serviceId` | string | — | **agents only**; unknown `categoryId`/`serviceId`/`requesterId` ids return `422` |
| `groupId` | string | the category's team | **agents only**; unknown ids return `422`. Without it, a category with a team (`group_id`) routes the ticket there |
| `dueAt` | ISO 8601 timestamp with offset | — | **agents only** (a non-agent token gets `403`); the manual due date, see [Due date](#due-date) |
| `externalRef` | string, 1–200 of `A-Z a-z 0-9 . _ : @ -`, starting with a letter or digit | — | **agents only** (a non-agent token gets `403`); monitoring dedup key, see below |
| `onDuplicate` | `return` \| `comment` | `return` | what a repeat with an open `externalRef` does |

For non-agent tokens, only `title`, `description`, `type`, `priority`, `impact`,
`urgency` are honored; all other fields fall back to defaults (an unknown
`requesterId`/`categoryId`/`serviceId` is still rejected with `422` before that
filtering). SLA response/resolve
deadlines are resolved from the service + priority at creation time. Agents may
pick a starting status, but only an **open** one (`NEW`, `OPEN`, `IN_PROGRESS`,
`PENDING`, `ON_HOLD`) — a ticket can't be born `RESOLVED`/`CLOSED`/`CANCELLED`,
which would skip breach stamping, automations and the survey pipeline (else `422`).

Routing on create: the ticket's group is `groupId`, else its category's team. An
`assigneeId` must be a member of that group (else `422`); without an assignee the
group's auto-assign strategy picks one, as for a ticket routed in the console.

**`PATCH /tickets/{id}` body** (agents only): `title` (min 3), `description`, `status`,
`priority`, `assigneeId` (nullable), `groupId` (nullable; unknown ids `422`),
`serviceId` (nullable; unknown ids `422`; on an open ticket a new service re-prices
the SLA deadlines like the console, see [SLA re-pricing](./modules.md)),
`dueAt` (ISO 8601 with offset, `null` clears; see [Due date](#due-date)),
`problemId` / `changeId` (integer, `null`
unlinks; applied through the console's `setTicketProblem` / `setTicketChange`, so
only someone who may act on the ticket can link it, else `403`). The serialized
ticket carries `group_id`, `service_id`, `problem_id` and `change_id`. Changing `groupId` works as
re-routing in the console: an assignee who is not a member of the new group is
cleared (unless the same request sets `assigneeId`, which must then be a member),
and the group's auto-assign strategy picks a new one. Changing `status`:

- The transition is validated against the **admin-configured workflow**
  ([`lib/workflow.ts`](../lib/workflow.ts): built-in map + admin overrides + role
  gates — the same rules the console enforces); a disallowed move returns `409`.
- A ticket merged into another (`mergedIntoId` set) can only move to `CANCELLED`; any other status returns `409` (undo the merge in the console first).
- Moving into `PENDING`/`ON_HOLD` pauses the SLA clock (in business time when the
  SLA carries a calendar); moving out resumes it.
- While a catalog request awaits approval (`approvalState` `PENDING`) the only
  allowed status change is `CANCELLED`; anything else returns `409`. Cancelling it
  sets `approvalState` to `CANCELLED` and withdraws the pending approvals.
- Changing `priority` re-measures the SLA response/resolve deadlines from the
  ticket's creation plus its banked pause time (the clock never restarts), via the
  shared `slaRepricePatch` (same contract as the console's `updateTicketField`).
- `RESOLVED` sets `resolvedAt` and computes `resolveBreached`; `CLOSED` sets `closedAt`.
- `RESOLVED`, `CLOSED` and `CANCELLED` release the ticket's external reference
  (see below), so the next alert with that key opens a new ticket.

#### Due date

Besides the SLA deadlines, a ticket carries a **manual due date**: the target an agent
sets in the console's due-date picker (`Ticket.dueDate`) and now also over the API as
`due_at`. Both fields are independent, and the precedence is fixed:

- `due_at` on `POST /tickets` and `PATCH /tickets/{id}` is a full ISO 8601 timestamp
  with an offset (`2026-12-01T10:00:00Z`, `2026-12-01T11:00:00+01:00`); a date alone,
  a timestamp without offset or free text is a `422`. On `PATCH`, `null` clears it.
  Only agent tokens may send it (a USER token gets `403` rather than a silently dropped
  field), and on `PATCH` the token's owner needs the console's right to act on the
  ticket (assignee, member of its team, or manager and above), else `403`. A past
  date is accepted, as in the console. Every change is audited ("Set due date to …").
- The manual date **never changes the SLA clock**: response and resolution deadlines,
  breach flags, pausing and escalations are computed from the SLA only, and setting
  or clearing `due_at` does not touch them. Re-pricing (new `priority` or `service_id`)
  moves the SLA deadlines, not the manual date.
- In responses `due_at` is the ticket's **effective** due date: the manual date when
  one is set, otherwise the SLA resolution deadline. `due_at_source` says which
  (`MANUAL`, `SLA`, or `null` when there is none), and `sla_due_at` always carries the
  SLA resolution deadline, so a client can compare the two.

```bash
curl -X POST -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"title":"Renew the TLS certificate","due_at":"2026-12-01T10:00:00Z"}' \
  "$BASE/tickets"
curl -X PATCH -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"due_at":null}' "$BASE/tickets/42"
```

#### Monitoring dedup (external reference)

Monitoring integrations (Zabbix, Wazuh, …) call the API per alert. With an
`external_ref` — the alert's stable key, e.g. `zabbix:event:12345` or
`wazuh:rule:92206:host:pc-042` — repeated alerts land in **one open ticket**:

| Request | Answer |
| --- | --- |
| `POST /tickets` with an `external_ref` no open ticket carries | `201`, the new ticket, `meta.deduplicated: false` |
| `POST /tickets` with the `external_ref` of an open ticket | `200`, **that** ticket, `meta.deduplicated: true`; nothing else in the body is applied |
| … with `on_duplicate: "comment"` | the same, and the request's `description` (its `title` when empty) is added to the open ticket as an **internal** note through the same path as `POST /tickets/{id}/comments` (`meta.comment`); when the token's owner may not write to that ticket the answer is that endpoint's `403`, with the ticket in `error.details.ticket` |
| `POST /tickets/ref/{ref}/resolve` | resolves the open ticket (`200`); `404` when none is open |
| `GET /tickets/ref/{ref}` | the open ticket, else the most recent one that carried the key; `404` if none |
| `GET /tickets?external_ref=…` | every ticket that ever carried the key |

The key is unique among **open** tickets (`NEW`, `OPEN`, `IN_PROGRESS`, `PENDING`,
`ON_HOLD`). Concurrent POSTs with the same new key (Wazuh fires integrations in
parallel) end in one ticket: the database's unique index picks the single
winner and the others answer `200` with it. Once the ticket reaches `RESOLVED`,
`CLOSED` or `CANCELLED` — through this endpoint, `PATCH`, the console, a macro,
an automation or a merge — the key is released and the next POST opens a new
ticket; the old one keeps `external_ref` as history (`external_ref_open: false`).
Reopening a resolved ticket does **not** reclaim the key (a newer ticket may
hold it by then): a reopened alert ticket is handled as a human ticket.

The resolve body is optional: `resolution_note`, `resolution_code`
(`RESOLUTION_CODES`), `internal` (default `true`: the note is an internal
comment; `false` makes it the public resolution reply). It runs the console's
resolution action as the token's owner (see [How the ITSM endpoints enforce the
console's rules](#how-the-itsm-endpoints-enforce-the-consoles-rules)): the
configured workflow map and role gates (a refused move is `409`), the merge and
approval rules, SLA stamping (`resolvedAt`, `resolveBreached`, a paused clock is
resumed first), the resolution comment and mail, and automations. Only someone
who may act on the ticket can resolve it (`403`): a manager or admin, the assignee, a
member of its group, or the account that **filed the ticket through the API** (its
requester with source `API`, or the account that created it on someone's behalf). The
last rule lets a monitoring integration close its own alert even when its account is
not a member of the group the ticket was routed to; it covers resolving only (comments,
merges and deletes still need the usual rights).

Ticket status enum: `NEW`, `OPEN`, `IN_PROGRESS`, `PENDING`, `ON_HOLD`, `RESOLVED`,
`CLOSED`, `CANCELLED`. Open statuses (matched by `?status=open`): `NEW`, `OPEN`,
`IN_PROGRESS`, `PENDING`, `ON_HOLD`.

### Assets

Asset `id` is a cuid string. Serialized shape ([`serializeAsset`](../app/api/v1/_serializers.ts)):

```json
{
  "id": "clx…", "asset_tag": "LT-0007", "name": "Dev Laptop 07", "type": "LAPTOP", "status": "IN_USE",
  "serial": "SN123", "model": "…", "manufacturer": "…",
  "location": "HQ", "location_ref": { "id": "…", "name": "Berlin HQ" },
  "ip_address": "10.0.0.7", "mac_address": "aa:bb:cc:dd:ee:01", "os": "Ubuntu 24.04",
  "cpu": "i5-12400T", "ram_gb": 16, "storage_gb": 512, "cost": 899, "purchase_date": "2024-05-01", "warranty_end": "2027-05-01",
  "notes": "…", "owner": { "id": "…", "name": "…", "email": "…" }, "group": { "id": "…", "name": "IT" },
  "external_id": null, "import_ref": "inventory:host:pc-042", "last_seen_at": "…",
  "created_at": "…", "updated_at": "…"
}
```

Asset request bodies use the camelCase field names (`ipAddress`); the snake_case
spelling (`ip_address`) is accepted too. Writable fields: `name`, `type`, `status`,
`assetTag`, `serial`, `model`, `manufacturer`, `location`, `locationId`, `ipAddress`,
`macAddress`, `os`, `cpu`, `ramGb`, `storageGb`, `cost`, `purchaseDate`, `warrantyEnd`
(`YYYY-MM-DD` or an ISO time), `notes`, `ownerId`, `groupId`, `lastSeenAt`. Text fields
are trimmed and an empty string is stored as `null`. Unknown `ownerId` / `groupId` /
`locationId` ids are a `422`; an asset tag or import reference that another asset
already uses is a `409`.

- **`POST /assets`:** `name` required, `type` (default `SERVER`), `status` (default
  `IN_USE`), any field above, plus `externalId`, `syncSourceId`, `importRef`.
- **`PATCH /assets/{id}`:** any field above; `null` clears a nullable one. Only
  values that actually change are written and audited; `meta.changed` lists them.
- **`GET /assets` filters:** `type`, `status`, `q` (substring of name, tag, serial),
  and exact matches for syncs: `serial`, `asset_tag`, `ip_address`, `mac_address`,
  `import_ref`, `owner_id`, `group_id`, `updated_since`.

#### Upsert by origin reference (for syncs)

`PUT /assets/ref/{ref}` is the entry point for an inventory sync. `{ref}` is the
asset's origin key, chosen by the caller, e.g. `inventory:host:pc-042` or
`glpi:computer:12` (1–200 characters: letters, digits and `. _ : @ -`; no `/`).
It is stored as `importRef` (unique).

- Unknown ref: the asset is created (`201`, `meta.created: true`); `name` is
  required, `type`/`status` default like `POST`.
- Known ref: only the fields sent are written (`200`, `meta.created: false`).
  Re-sending unchanged facts changes nothing and writes **no** audit row, so a
  sync can push its full state every run; `meta.changed` lists what did change.
- The body is **strict** (unknown field = `422`): in a sync a typo must fail
  loudly. Two syncs creating the same ref at once end in one asset.
- `GET /assets/ref/{ref}` reads it back.

#### Relations (CMDB graph)

- `GET /assets/{id}/relations`: the asset's edges in both directions
  (`direction`: `outgoing` when this asset is the source, `other` = the far end).
- `POST /assets/{id}/relations` `{ "target_id": "…", "type": "RUNS_ON" }` (`type`
  default `DEPENDS_ON`; `DEPENDS_ON`, `CONNECTS_TO`, `RUNS_ON`, `HOSTS`, `PART_OF`,
  `BACKS_UP`): through the console's `addAssetRelation` (no self-links, both ends
  must exist, an identical edge is kept, not duplicated).
- `DELETE /assets/{id}/relations/{relation_id}`: the edge must touch this asset,
  else `404`.

Asset type and status enums are defined in [`lib/constants.ts`](../lib/constants.ts)
(`ASSET_TYPES`: `SERVER`, `WORKSTATION`, `LAPTOP`, `NETWORK`, `SOFTWARE`, `MOBILE`,
`PRINTER`, `VM`, `CLOUD`, `SERVICE`, `MONITOR`, `PHONE`; `ASSET_STATUSES`: `IN_USE`,
`IN_STOCK`, `MAINTENANCE`, `RETIRED`, `DISPOSED`).

### Vendors & licenses

Agent tokens only; writes need a token owned by a **MANAGER or above** (the
console's rule for vendors, contracts and licenses; else `403`). License writes go
through the console's actions in `lib/actions/contracts.ts`; vendor and contract
writes follow [Managed configuration records](#managed-configuration-records).
Bodies are snake_case and strict.

- `GET /vendors` (`name` exact, `q`, `active`), `POST /vendors` `{ name, website?,
  email?, phone?, notes?, active?, import_ref? }` (names are unique: duplicate `409`
  with the existing `id`), `GET` / `PATCH` / `DELETE /vendors/{id}` (`active` to
  deactivate; fields left out keep their value; contracts and licenses of a
  deleted vendor stay, without a vendor), `GET` / `PUT /vendors/ref/{ref}`.
- Contracts: see [Contracts](#contracts).
- `GET /licenses` (`vendor_id`, `q`, `asset_id` / `user_id` = licenses assigned to
  it), `POST /licenses` `{ name, license_type (default PER_USER), seats (default 1),
  vendor_id?, contract_id?, owner_id?, expires_at? (YYYY-MM-DD), cost?, notes? }`,
  `GET` / `PATCH /licenses/{id}`. The serialized license carries `seats`,
  `used_seats`, `over_allocated` and its `assignments`.
- `POST /licenses/{id}/assignments` `{ asset_id?, user_id? }` (at least one)
  assigns a seat; a duplicate seat is refused (`409`); more seats than purchased
  are allowed and show as `over_allocated`. `DELETE
  /licenses/{id}/assignments/{assignment_id}` releases one.

### Recurring tickets

Schedules that create a ticket per occurrence (GLPI "recurrent items"; see the
Recurring tickets module in [modules.md](./modules.md)). Agent tokens only; writes
need a token owned by a **MANAGER or above** (else `403`) and run the console's
actions in `lib/actions/recurring-tickets.ts` as the token owner, so validation,
audit rows and `next_due_at` recomputation are the console's. Bodies are
snake_case and strict ([`lib/recurring-ticket-input.ts`](../lib/recurring-ticket-input.ts)).

- `GET /recurring-tickets` (`active` = `true` / `false`, `q` on name and title,
  `import_ref`), ordered by `next_due_at`.
- `POST /recurring-tickets` `{ name, title, frequency (DAILY | WEEKLY | MONTHLY |
  YEARLY), first_due_at, description?, type? (default REQUEST), priority?, impact?,
  urgency? (default MEDIUM), requester_id? (default: the token owner), assignee_id?,
  group_id?, category_id?, service_id?, interval? (default 1), timezone? (IANA,
  default UTC), create_before_days? (default 0), active? (default true),
  import_ref?, last_created_for? }` → `201`.
  - `first_due_at` is the due time of the first occurrence: wall-clock time in
    `timezone` (`2027-01-31T09:00`) or an ISO time with offset. Later occurrences
    keep that wall-clock time across DST; monthly/yearly dates past a month's end
    clamp to its last day (Jan 31 → Feb 28/29 → Mar 31).
  - `create_before_days` is `0`–`365`. It may be longer than one step (a weekly
    check created 30 days ahead): every occurrence whose window is open gets its
    own ticket. At most 31 occurrences may be open at once, so short steps are
    capped (every day: `30`; every week: `216`); else `422` on `create_before_days`.
  - **History import:** `import_ref` (e.g. `glpi:ticketrecurrent:7`, unique) makes
    re-runs idempotent: an existing ref answers `200` with `meta.created: false`
    and changes nothing. `last_created_for` (ISO with offset) is the due time of the
    last occurrence the source system already created, so it is not created again.
  - The first `next_due_at` is the first occurrence that is not due yet (and after
    `last_created_for`); occurrences in the past are never created retroactively.
- `GET /recurring-tickets/{id}`; `PATCH /recurring-tickets/{id}` (any field above
  except `import_ref` / `last_created_for`; left-out fields keep their value, `null`
  clears an id, `requester_id: null` = the schedule's creator). A changed recurrence
  (`frequency`, `interval`, `timezone`, `first_due_at`, `create_before_days`) or
  `active: true` after a pause recomputes `next_due_at`; `active: false` pauses.
  When only `timezone` changes, `first_due_at` keeps its wall-clock time.
- `DELETE /recurring-tickets/{id}` → `{ id, deleted: true }`; tickets the schedule
  already created stay.

A schedule serializes its template and recurrence plus `next_due_at` (next
occurrence still to create), `next_create_at` (when its ticket will be created),
`last_created_for`, `last_ticket_id`, `last_error` (why the last attempt failed),
`import_ref`, `created_by_id`. Generated tickets have `source = RECURRING` and the
occurrence's due time as their due date.

### Knowledge articles

Agent tokens only. Bodies are sent as Markdown (default) or HTML
(`body_format: "html"`) and stored as sanitised HTML, like articles written in the
console; responses carry the stored form (`body_format` is `html`). A body with no
readable text left after sanitising is a `422`.

An article: `id`, `slug`, `title`, `excerpt`, `body`, `body_format`, `status`
(`DRAFT`/`REVIEW`/`PUBLISHED`/`RETIRED`), `visibility` (`INTERNAL` = agents only,
`PUBLIC` = also the portal), `category_id`, `author_id`, `approved_by_id`,
`import_ref`, `views`, `published_at`, `approved_at`, `created_at`, `updated_at`.
Lists leave out `body` and `body_format`.

- **`GET /articles`** — newest change first, paginated. Filters: `status`,
  `visibility`, `category_id`, `import_ref`, `updated_since` (ISO time), `q` (title
  or excerpt).
- **`POST /articles`** — `title` (3–160), `body`, optional `body_format`, `excerpt`
  (≤ 300), `visibility` (default `INTERNAL`), `category_id`, `import_ref`. Always a
  `DRAFT` authored by the token's owner. An `import_ref` already in use is a `409`
  with the article's `id`.
- **`PATCH /articles/{id}`** — any of the fields above except `import_ref`; only
  the fields sent change, `null` clears `excerpt`/`category_id`. Every edit is a new
  revision; a `PUBLISHED` article edited by a token below MANAGER goes back to
  `REVIEW` (and the managers are notified), as in the console.
- **`DELETE /articles/{id}`** — removes the article with its revisions and links.
- **`POST /articles/{id}/transitions`** `{ "to": "REVIEW" }` — runs the console's
  status action: the moves of the article page (`409` otherwise), and publishing
  needs a MANAGER+ owner who is not the author (`403`).

**Keeping an FAQ in step with a source — `PUT /articles/ref/{ref}`.** `ref` has
the charset of `external_ref` (e.g. `faq:vpn-setup`). The body is the article's
full desired content: `title`, `body` (required), `body_format`, `excerpt`,
`visibility`, `category_id`, `status`. A new ref creates the article (`201`,
`DRAFT` unless `status` says otherwise); an existing one gets the fields that
differ as one new revision (`200`). Sending the same content again writes nothing
— no revision, no audit row; `meta.changed` lists what changed (empty when
nothing did), `meta.created` says whether it was new. Fields left out keep their
value.

Setting `status` publishes (or retires) without the review, so it needs the
`kb:publish` scope (or `admin`) and a token owned by an ADMIN (else `403`); a publish stamps the
token's owner as approver. Without `status`, an existing article keeps its status,
except that a `PUBLISHED` one changed by a token below MANAGER goes back to
`REVIEW`.

### Services

Services are writable CMDB objects with a service number, supporting CIs and
service-to-service dependencies; the model and the impact rules are described in
[services.md](./services.md). Every endpoint needs an agent token; writes need a
token owned by a **MANAGER or ADMIN** (else `403`), like categories. Bodies are
snake_case and strict (an unknown field is a `422`), from
[`lib/api-service-input.ts`](../lib/api-service-input.ts). Every write is audited.

`GET /services` returns all services (no pagination), each with its ids, its
category name and its SLA targets:

```json
{
  "data": [
    {
      "id": "svc_…",
      "code": "S-01",
      "name": "Email",
      "description": "…",
      "status": "OPERATIONAL",
      "criticality": "HIGH",
      "icon": "Mail",
      "category": "Communications",
      "category_id": "cat_…",
      "owner_id": "usr_…",
      "sla_id": "sla_…",
      "group_id": "grp_…",
      "sla": { "name": "Gold", "response_mins": 30, "resolve_mins": 240 },
      "import_ref": "catalog:mail",
      "created_at": "2026-11-01T08:00:00.000Z",
      "updated_at": "2026-11-09T10:00:00.000Z"
    }
  ]
}
```

`category` is the category name (or `null`); `sla` is `null` when no SLA is
attached. Filters: `status`, `criticality`, `code`, `import_ref` (exact) and `q`
(name or code).

`GET /services/{id}` (and `GET /services/ref/{ref}`) adds the links:

```json
{
  "data": {
    "id": "svc_…", "code": "S-01", "name": "Email", "…": "…",
    "assets": [{ "id": "ast_…", "name": "mail-01", "type": "SERVER", "status": "IN_USE", "import_ref": null }],
    "depends_on": [{ "service_id": "svc_dir", "code": "S-02", "name": "Directory", "status": "OPERATIONAL", "criticality": "CRITICAL", "note": "sign-in" }],
    "used_by": []
  }
}
```

**Writable fields** (`POST /services`, `PATCH /services/{id}`, `PUT /services/ref/{ref}`):
`name` (2-120, unique), `code` (1-32 of letters, digits and `. _ / -`, unique;
`null` clears), `description`, `status` (`SERVICE_STATUSES`), `criticality`
(`CRITICALITIES`), `icon`, `category_id`, `owner_id`, `sla_id`, `group_id` (all
nullable), `asset_ids` (the supporting CIs; **replaces the set**, `[]` unlinks all)
and `depends_on` (the services it needs; **replaces the set**). A `depends_on` entry
is `{ "service_id": "…" }` or `{ "service_ref": "<import_ref>" }` (exactly one), with
an optional `note`. `POST` also takes `import_ref`. `PATCH` changes only the fields
sent. Responses carry the detail view plus `meta.created` and `meta.changed` (the
fields that actually changed; an unchanged body writes nothing and no audit row).

**`PUT /services/ref/{ref}`** upserts by origin reference: it creates the service
(`201`, `name` required) when the ref is new and otherwise writes only the fields
sent (`200`). Re-sending the same facts is a no-op, so a sync can push its whole
service map on every run; because `depends_on` can name services by `service_ref`,
the map can be pushed in dependency order without knowing ids. Two runs creating
the same ref at once end as one create and one update.

**Refusals** carry `details.code`:

| Status | `details.code` | When |
| --- | --- | --- |
| `422` | `self_dependency` | `depends_on` names the service itself |
| `422` | `dependency_cycle` | the set would close a cycle; `details.cycle` is the path as `{ id, name }` |
| `422` | `unknown_reference` | an unknown category / owner / SLA / group / asset / `service_id` / `service_ref` |
| `422` | `duplicate_entry` | the same asset or service listed twice |
| `409` | `name_taken`, `code_taken`, `import_ref_taken` | the value is used by another service (`details.id`) |
| `409` | `service_in_use` | `DELETE` while tickets, catalog items, dependent services, status incidents, change templates, recurring tickets or freeze windows reference it; `details.references` counts them and `details.suggestion` is `{ "status": "RETIRED" }` |

`DELETE /services/{id}` removes an unreferenced service with its own CI links and
dependencies. Retire a referenced one instead (`PATCH` with `"status": "RETIRED"`).

**Impact.** `GET /services/{id}/impact` lists the services that go down with the
service; `GET /assets/{id}/services` the services an outage of the asset hits. Each
entry is `{ service_id, code, name, status, criticality, depth, direct, via }`,
nearest first: `depth` 0 runs on a failed CI (`direct` when it is the asked asset
itself), higher depths are dependency hops, and `via` (`{ kind: "asset" | "service",
id, name }`) is what it was reached through. The rules are in
[services.md](./services.md#impact).

### Health

`GET /health` is for load balancers, monitoring and update tooling. It needs no token and stays
reachable while maintenance mode blocks everything else:

```json
{ "data": { "status": "ok", "maintenance": false } }
```

`status` is `ok` while the app and its database answer; when the database does not, the answer is
`503` with `"status": "unavailable"`. `maintenance` is `true` while a blocking maintenance window
runs. Send any valid API token (any scope) to also get the running release, e.g. to check what an
update installed or what `SERVIO_VERSION` should say ([updates.md](./updates.md#compose-and-the-running-version)):

```json
{ "data": { "status": "ok", "maintenance": false, "version": "0.6.0" } }
```

Anonymous callers never see the version. A token that is sent but invalid gets `401`, like on
every other endpoint.

### How the ITSM endpoints enforce the console's rules

Changes, problems, ticket links and recurring tickets do not re-implement their business rules.
The handlers run the console's own server actions (`lib/actions/changes.ts`,
`lib/actions/problems.ts`, `lib/actions/tickets.ts`) **as the token's owner**:
[`lib/api-actor.ts`](../lib/api-actor.ts) puts the owner's id in an
`AsyncLocalStorage` scope that `getSessionUser()` in
[`lib/session.ts`](../lib/session.ts) consults before the Auth.js session. The
role and `isActive` are read from the user row on every call. So the transition
map and role gates, CAB seating and separation of duties, change freezes,
standard-template demotion, field locks after `CLOSED`/`CANCELLED`, required
custom fields and the audit trail (attributed to the token owner) behave exactly
as in the UI. Only `runAsApiActor` enters that scope, and only the `/api/v1`
handlers call it after `guard()` authenticated the token.

The actions report refusals as text; the API keeps it as `error.message` and maps
it to a status ([`refusalStatus`](../lib/api-itsm-input.ts)): "not found" `404`,
permission refusals `403`, invalid input `422`, everything else (workflow,
freeze, lock, concurrency) `409`.

Request bodies of these endpoints are `snake_case` like the responses and **strict**: an unknown field is a
`422`, so a typo like `rollback_plna` cannot silently drop a rollback plan.
Bodies are validated by the Zod schemas in
[`lib/api-itsm-input.ts`](../lib/api-itsm-input.ts), from which the OpenAPI
request schemas are generated. Text fields (`description`, comments) are plain
text; editing a description through the API replaces its rich-text version.

### Changes

Change `id` is numeric; `ref` is `CHG-0001`. Serialized shape
([`serializeChange`](../app/api/v1/_serializers.ts)):

```json
{
  "id": 8, "ref": "CHG-0008", "title": "Patch dc01", "description": "…",
  "type": "NORMAL", "status": "CLOSED", "risk": "LOW", "priority": "MEDIUM", "impact": "MEDIUM",
  "reason": "…", "implementation_plan": "…", "rollback_plan": "…",
  "outcome": "SUCCESSFUL", "closure_notes": "…", "cancel_reason": null,
  "custom_fields": {}, "assignee": { "id": "…", "name": "…", "email": "…" }, "created_by": { … },
  "group": { "id": "…", "name": "Infrastructure" }, "category": null,
  "problem_id": 5, "release_id": null, "template_id": null,
  "approvals": [{ "id": "…", "status": "APPROVED", "comment": "ok", "decided_at": "…", "approver": { … } }],
  "assets": [{ "id": "…", "name": "dc01", "type": "SERVER" }],
  "comment_count": 2,
  "planned_start": "…", "planned_end": "…", "actual_start": "…", "actual_end": "…",
  "created_at": "…", "updated_at": "…"
}
```

**`GET /changes` query:** `status` (a status, or `open` = not `CLOSED`/`REJECTED`/
`FAILED`/`CANCELLED`), `type`, `risk`, `assignee_id`, `group_id`, `category_id`,
`problem_id`, `updated_since` (ISO time), `q` (substring of title, description,
reason, both plans, closure notes and comment bodies), `page`, `per_page`. Sorted
by `updated_at` descending.

**`POST /changes` body:** `title` (min 3; required unless a template is given), `description`, `type`
(`STANDARD`/`NORMAL`/`EMERGENCY`, default `NORMAL`), `risk`, `priority`, `impact`
(default `MEDIUM`), `reason`, `implementation_plan`, `rollback_plan`,
`assignee_id`, `group_id`, `category_id`, `planned_start`/`planned_end` (ISO with
offset), `asset_ids` (affected CIs), `custom_fields` (`{ key: value }`),
`template_id` / `template_ref` (see below). Without a template always
created in `DRAFT`, through `createChange` (standard-type rule, window check,
required custom fields, unknown CI → `422`).

**Creating from a change template.** Add `template_id` (see `GET /change-templates`) or
`template_ref` (the template's `import_ref`; exactly one of them) and the change starts
from the template, as "New change from template" does in the console. `title` becomes
optional (the template's title is used) and every other field is an override: an absent
key keeps the template's value. Sending `null` for `group_id` or `category_id` clears the
template's team or category; `assignee_id`, `planned_start`/`planned_end`, `asset_ids`
and `custom_fields` are the requester's own, as in the console.

- **A STANDARD template** fixes `type`, `risk`, `impact`, `implementation_plan` and
  `rollback_plan`, because its pre-approval is earned by exactly that procedure. Sending
  a different value is a `422` naming the field (it is not dropped silently); sending the
  template's own value is accepted. `type` must always equal the template's.
  A **NORMAL** template fixes only `type`; risk, impact and plans may be overridden.
- **Pre-approval is the console's, not a new path.** The change is created as a draft with
  `template_id` recorded (`template_id` in the response), then submitted through the same
  STANDARD path as the "Submit" action: an active STANDARD template yields a `STANDARD`
  change in `APPROVED` without a CAB, after the same freeze-window check. If that is
  refused, the change stays a `DRAFT` and the response carries `meta.approval_error`.
  `meta.pre_approved` tells whether it was approved. Without a template, `type: "STANDARD"`
  is still refused. A NORMAL template's change stays a draft for the CAB.
- An **inactive** template is a `409`; an unknown `template_id`/`template_ref`, or an
  unknown `assignee_id`, `group_id`, `category_id` or `asset_ids`, a `422`.
- **Who may:** the same as `POST /changes` (scope `changes:write`, token owned by an agent).
  The template is read by the server itself, so no catalog scope is needed to create from
  it. To *find* templates a client lists them with `GET /change-templates`, which needs
  `catalog:read` (agent tokens): `?active=true` for the usable ones, `?type=STANDARD`,
  `?q=` for the name; each carries `id` and `import_ref`. A client that knows the
  `import_ref` of its template can skip the lookup and send `template_ref`.

```json
{ "template_ref": "tpl:rotate-cert", "planned_start": "2026-12-01T10:00:00Z", "planned_end": "2026-12-01T11:00:00Z", "asset_ids": ["…"] }
```

answers `201` with the change (`"type": "STANDARD"`, `"status": "APPROVED"`) and
`"meta": { "template_id": "…", "pre_approved": true }`.

**`PATCH /changes/{id}` body:** any of `title`, `description`, `type`, `risk`,
`priority`, `impact`, `assignee_id`, `group_id`, `category_id` (the three nullable),
`reason`, `implementation_plan`, `rollback_plan` (nullable), `planned_start`,
`planned_end` (with `reschedule_reason` when an approved change's window moves, and
`justification` for an emergency change moving into a freeze), `problem_id`
(nullable). The edits are applied in a fixed order (details, fields with the
group before the assignee, plans, window, problem link), each through the action
that owns it. When one is refused, the earlier ones stay applied: the error's
`details` hold `field`, `applied` and the change as it now is. `status` is not
accepted here.

**`POST /changes/{id}/transitions` body:** `to` plus `outcome`, `closure_notes`,
`cancel_reason`, `justification` as the move needs them.

- `to: "APPROVAL"` submits a draft: plans and window required, freeze check (an
  `EMERGENCY` change may pass a freeze with a `justification`; the refusal then
  carries `details.needs_justification: true`), CAB seated and notified. A
  standard change from an active template is approved directly.
- `APPROVED` / `REJECTED` cannot be set by hand (`409`): the board decides through
  `POST /changes/{id}/approvals/{approval_id}` with `{ "decision": "APPROVED" |
  "REJECTED", "comment"? }`. Only the seated approver (or an admin) may decide, and
  never on a change they requested or own (`409`), unless an admin allowed
  self-approval (setting `CHANGE_SELF_APPROVAL`, see [modules.md](modules.md#approvals)).
  Then the requester or owner may decide their **own** seat: `comment` becomes
  required as the justification (`422` without it), their role must still fit the
  change's risk (`403`), and in `ALWAYS` mode their decision settles the board on its
  own. A client can tell a self-approval seat by comparing `approver.id` with the
  change's `created_by.id` and `assignee.id`.
- All other moves follow the configured transition map and role gates (`409` when
  not allowed). `IN_PROGRESS` stamps `actual_start`, closing stamps `actual_end`.
  `CLOSED`/`FAILED` need an `outcome` (`SUCCESSFUL`, `SUCCESSFUL_WITH_ISSUES`,
  `FAILED`, `ROLLED_BACK`), `CANCELLED` a `cancel_reason`.

Once `CLOSED` or `CANCELLED`, the change's fields are locked (`409`); comments and
the problem link stay editable, as in the console.

### Problems

`ref` is `PRB-0001`. The serialized problem has `id`, `ref`, `title`,
`description`, `status`, `priority`, `impact`, `root_cause`, `workaround`,
`custom_fields`, `assignee`, `group`, `category`, `tickets` (`id`, `ref`, `title`,
`status`), `changes` (`id`, `ref`, `title`, `status`), `asset_ids` and `assets`
(`id`, `name`, `type`: the configuration items the problem affects), `comment_count`,
`resolved_at`, `created_at`, `updated_at`.

- **`GET /problems` query:** `status` (or `open` = not `RESOLVED`/`CLOSED`),
  `priority`, `assignee_id`, `group_id`, `category_id`, `updated_since`, `q` (title,
  description, root cause, workaround, comments).
- **`POST /problems` body:** `title` (required), `description`, `status` (default
  `NEW`), `priority`, `impact`, `assignee_id`, `group_id`, `category_id`,
  `custom_fields`, `asset_ids` (the affected configuration items; an unknown id is a
  `422`), through `createProblem`.
- **`PATCH /problems/{id}` body:** `title`, `description`, `priority`, `impact`,
  `assignee_id`, `group_id`, `category_id`, `root_cause`, `workaround`, `asset_ids`
  (replaces the affected configuration items, `[]` removes them all; an unchanged set
  writes nothing); same ordering and partial-failure contract as changes.
- **`POST /problems/{id}/transitions` body:** `{ "to": "<status>" }`. A status that
  needs documentation (e.g. `KNOWN_ERROR` needs a workaround) is refused with `409`
  until it is set via `PATCH`.

Link tickets with `PATCH /tickets/{id}` (`problemId`) and changes with
`PATCH /changes/{id}` (`problem_id`). The affected assets of the problem itself are
`asset_ids`; the problem page derives its affected services from them together with
the assets of its linked incidents and changes.

```bash
# create a problem that affects two configuration items
curl -X POST "$BASE/api/v1/problems" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"   -d '{"title": "Mail delivery stalls under load", "priority": "HIGH", "asset_ids": ["'$MAIL_ASSET'", "'$DB_ASSET'"]}'
# -> { "data": { "ref": "PRB-0007", "asset_ids": ["...", "..."], "assets": [ { "id": "...", "name": "mail-01", "type": "SERVER" }, ... ] } }

# replace the set later (the links stay editable on a closed problem)
curl -X PATCH "$BASE/api/v1/problems/7" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" -d '{"asset_ids": ["'$DB_ASSET'"]}'
```

### Comments

`GET` returns the thread oldest first, paginated: `id`, `body`, `body_html`,
`internal`, `author`, `created_at` (tickets also `channel`). `POST` takes
`{ "body": "…", "internal": true }`. **`internal` defaults to `true`**, so an
automation has to opt in to writing to a requester. On tickets a public reply
behaves like one typed in the console: it stamps the first response, notifies
watchers and mentions and emails the requester. Change and problem comments send
no mail. Every comment writes an audit row as the token owner.

### Attachments

Files on tickets, changes, problems, assets and licenses live under
`/{entity}/{id}/attachments` (`entity` = `tickets`, `changes`, `problems`, `assets`
or `licenses`; `{id}` is numeric for the first three, a cuid for assets and
licenses). They are the same files the console shows: the ticket's Details tab and
comment thread, and the Attachments card in the overview tab of a change, problem, asset
or license. The handlers ([`app/api/v1/_attachments.ts`](../app/api/v1/_attachments.ts))
use the console's intake ([`lib/attachment-upload.ts`](../lib/attachment-upload.ts)):
the same storage driver, per-file cap, type allow-list and magic-byte check, and the
console's `deleteAttachment` for removals.

**Who may do what.** Tickets follow the ticket rules: an agent token reads the files
of every ticket and writes (upload, delete) only where its owner may act on the
ticket (assignee, member of the ticket's group, or MANAGER+, as for
`POST /tickets/{id}/comments`, else `403`). A `USER` token sees only its own tickets
(another ticket is a `404`, never a `403`), never sees files on internal notes, may
upload to its own ticket while it is not `CLOSED`/`CANCELLED`, and may delete only
files it uploaded. Changes, problems and assets are agent-only (`403` for a `USER`
token); license files are read by agents and written by **MANAGER+** (the console's
contracts rule). An attachment id that belongs to another record, or that the token
cannot see, is a `404`.

- **`GET /{entity}/{id}/attachments`** (paginated, oldest first): `id`, `filename`
  (the stored, sanitized name), `content_type`, `size` (bytes), `comment_id`
  (tickets: the comment the file belongs to, else `null`), `uploaded_by`
  (`id`, `name`, `email` or `null`), `created_at` and `download_url`. A ticket's list
  includes the files of its comments.
- **`GET /{entity}/{id}/attachments/{attachment_id}`** streams the bytes as stored
  (byte-identical to the upload), with the stored `Content-Type`, `Content-Length`,
  and `Content-Disposition: attachment; filename="…"; filename*=UTF-8''…` (RFC 5987/6266:
  the quoted fallback is printable ASCII only, the exact name is percent-encoded).
  Always a download, never inline, plus `X-Content-Type-Options: nosniff` and a
  sandboxing CSP. The blob is located by its server-generated storage key, so
  nothing in the request can address a path.
- **`POST /{entity}/{id}/attachments`** takes `multipart/form-data` with one part
  `file` and optionally `comment_id` (tickets only: a comment on this ticket; a
  `USER` token only its own public reply; a file on a comment belongs to the
  comment). Responds `201` with the attachment as listed. The form is strict: an
  unknown or repeated part is a `422`. Refusals: `413` larger than `MAX_UPLOAD_MB`
  (Admin Settings, default 15), `415` not multipart or a type / extension / content
  not on the allow-list, `422` no or empty file or an unparsable body, `409` the
  ticket is `CLOSED`/`CANCELLED`, `429` too many uploads (`USER` tokens only,
  `UPLOAD_RATE_LIMIT` per window, shared with the portal; `Retry-After` is set).
  The body is capped while it streams, so an oversized upload is refused without
  being buffered. Next.js passes request bodies through `proxy.ts` only up to
  `PROXY_MAX_BODY_MB` (build time, 32 MB in the published image); a body cut short
  there is reported as `413` when the client declared its `Content-Length`.
- **History import:** a token with the **`import:write` scope (or `admin`) owned by an `ADMIN`** (the
  rule of [History import](#history-import), else `403`) may also send
  `created_at` (ISO with offset, not in the future) and `uploaded_by_id` (an
  existing user, else `422`), and may add files to a closed ticket, e.g. the
  documents of a record from another ITSM tool or the key file of a license.
  - `import_ref` (at most 200 characters, unique across all attachments, e.g.
    `glpi:document:42`) makes re-runs idempotent: when this record already has a
    file with that ref, the upload answers `200` with it and `meta.created: false`,
    stores nothing and writes no audit row. A new ref answers `201` with
    `meta.created: true`. A ref already used on **another** record is a `409`: a
    source file linked to several records needs one ref per record
    (`glpi:document:42:change:129`). Listed files carry `import_ref`.
- **`DELETE /{entity}/{id}/attachments/{attachment_id}`** removes the row and the
  stored blob; responds `{ "data": { "id": "…", "deleted": true } }`.

Each upload writes an audit row (`Attachment`, `CREATE`, "Uploaded … to CHG-0008 via
API" or "Imported …"), each removal one (`DELETE`), as the token owner.

### History import

`POST /import/tickets`, `/import/problems`, `/import/changes` write one record **as
it was in the source system** (e.g. when migrating from GLPI): its final status,
original timestamps, closure details and comment thread. This deliberately
bypasses the lifecycle (no transition map, CAB, SLA clock, mail or automations),
so it needs a token with the **`import:write` scope (or `admin`) whose owner is an `ADMIN`** (else
`403`). The bodies are defined in
[`lib/api-import-input.ts`](../lib/api-import-input.ts) and validated strictly.

- **`import_ref`** (required, ≤ 200 chars, e.g. `glpi:change:129`) identifies the
  source record and is stored as `importRef` (unique). Sending the same ref again
  returns the existing record with `200` and `meta.created: false`; nothing is
  overwritten, so a migration script can be re-run. New records return `201` with
  `meta.created: true`. List endpoints filter by `import_ref`, and every
  serialized ticket, problem and change carries `import_ref`.
- **Required:** `import_ref`, `title`, `status` (any status of the entity, also
  ones the console only reaches through workflows, like `APPROVED`), `created_at`.
- **Timestamps** are ISO with offset. `updated_at` defaults to the latest
  timestamp in the record, including comments. A timestamp before `created_at`
  or an end before its start is a `422`.
- **Changes:** the change fields of `POST /changes` plus `status`, `outcome`,
  `closure_notes`, `cancel_reason`, `created_by_id` (default: the token owner),
  `problem_id`, `actual_start`/`actual_end`. **Problems:** `status`,
  `root_cause`, `workaround`, `resolved_at`. **Tickets:** `type`, `status`,
  `priority`, `impact`, `urgency`, `requester_id` (default: the token owner),
  `assignee_id`, `group_id`, `category_id`, `service_id`, `problem_id`,
  `change_id`, `resolution_code`, `resolution_note`, `first_response_at`,
  `resolved_at`, `closed_at`; imported tickets have `source = API`, no SLA and no
  breach flags.
- **`comments`** (up to 1000): `{ import_ref (optional), body, internal
  (default true), author_id (default: the token owner), created_at }`. The
  comment `import_ref` (≤ 200 chars, e.g. `glpi:followup:812`) is the source id
  of the comment, unique within its record (sending one twice in a body is a
  `422`); the comment endpoints return it as `import_ref`.
- Every referenced id (users incl. comment authors, group, category, service,
  problem, change) is checked first; unknown ids are a `422`, never a `500`.
- One audit row per record (`CREATE`, "Imported from <ref> via API").

Import problems first, then changes and tickets that point at them via
`problem_id` (look ids up with `GET /problems?import_ref=…`). Once imported, a
record is an ordinary one: e.g. a `CLOSED` change is locked like any other —
for the console and the regular API. Only the update mode below rewrites it.

#### Update mode for re-runs

`PUT /import/{tickets|problems|changes}/{import_ref}` brings an imported record
up to the source system's current state, e.g. at cut-over, when a change that
was `DRAFT` at the first import has been closed since and got another comment.
Same token rules (`import:write` scope + `ADMIN` owner) and the same strict body as
the `POST` import; `import_ref` comes from the path (URL-encoded, e.g.
`glpi%3Achange%3A129`) and may be repeated in the body only with the same
value (else `422`). The same checks apply (timeline, unknown ids → `422`).

- **New ref:** the record is created exactly like the `POST` import → `201`,
  `meta.result: "created"`.
- **Existing ref:** the payload is the record's **full current state**. Every
  field the import writes is replaced with the payload's value; an omitted
  optional field falls back to the import default (`risk` `MEDIUM`, `outcome`
  `null`, …), exactly as on a first import. Not touched: the ticket `prefix`
  (the ref stays stable when `type` changes) and `source`; `created_by_id` /
  `requester_id` (they default to the token owner) and `custom_fields` unless
  sent (`{}` clears them); everything outside the import (SLA fields,
  approvals, affected CIs, links, attachments). Lifecycle rules do not apply,
  so a closed or locked record is updated too.
- **Comments are only ever appended**, never edited or removed (comments added
  in Servio after the import stay). A payload comment counts as present when
  the record has a comment with the same `import_ref`, or else — without a
  ref, or with a ref not stored yet (a thread first imported without refs) —
  a ref-less comment with the same `body` and the same `created_at` (to the
  millisecond). Each stored comment matches once, so two identical source
  comments stay two. Sending comment refs makes the dedup robust against
  edited bodies.
- **`created_at`** is part of the source state and replaced when it differs,
  but may not move past the record's earliest comment (`422`).
- **`updated_at`** follows the import rules (the sent value, else the latest
  timestamp in the payload). It is written with any change; on its own it only
  counts as a change when it was sent and differs, so a derived value never
  turns an otherwise identical run into an update.
- **Response:** the record, plus `meta.result` (`created` | `updated` |
  `unchanged`), `meta.changed` (API field names whose value changed, e.g.
  `["status", "outcome", "closure_notes", "actual_end"]`; on `created` every
  field written, defaults included) and `meta.comments_added`. `updated` writes the fields and the
  new comments in one statement and one audit row (`UPDATE`, "Re-imported from
  <ref> via API", meta with `changed` and `commentsAdded`); `unchanged`
  (`200`) writes nothing and no audit row.
- Only records that carry this `importRef` are found: a natively created record
  (no `importRef`) can never be addressed. The `POST` import is unchanged (an
  existing ref is still returned as is).

### Managed configuration records

Catalog items, change templates, contracts and vendors are configuration a
MANAGER maintains in the console, so the endpoints share one shape:

- **Reads** need an agent token; **writes** a token owned by a **MANAGER or ADMIN**
  (else `403`). Bodies are snake_case and strict (unknown keys: `422`).
- `POST /{resource}` creates; `GET` / `PATCH` / `DELETE /{resource}/{id}` read,
  edit and delete. `PATCH` changes only the fields sent (`null` clears a nullable
  one) and answers `meta.changed` with the field names that changed; an unchanged
  body writes nothing and no audit row.
- **Upsert by origin reference**: `import_ref` (optional, unique; same charset as
  the asset reference, no `/`) is the key of the record in an external source.
  `PUT /{resource}/ref/{ref}` creates the record (`201`, the fields a new record
  needs must be present) when the reference is new, otherwise writes only the fields
  sent (`200`); `meta.created` and `meta.changed` say what happened. The ref comes
  from the path (the upsert body has no `import_ref`); `PATCH` with `import_ref`
  adopts an existing record (`null` releases it). `GET /{resource}/ref/{ref}` reads it.
- A unique value already in use (`import_ref`, and the name of vendors and change
  templates) is a `409` with the existing record's `id` in `details`. Unknown ids
  (category, service, group, vendor, owner, asset, approver) are a `422` naming the field.
- Every write leaves an audit row (`… via API` or `… via API (<ref>)`).

#### Catalog items

`GET /catalog-items` (`q` name, `category_id`, `service_id`, `group_id`,
`published=true|false`; ordered like the catalog). Fields:

| Field | Type | Notes |
| --- | --- | --- |
| `name` | string, 2–200 | required on create |
| `description`, `short_description`, `icon` | string \| null | `icon` is a lucide icon name |
| `category_id`, `service_id` | string \| null | the service pre-routes and prices the SLA of a request |
| `group_id` | string \| null | team requests are routed to; `null` = the service's team, else the category's, else the triage team |
| `ticket_type` | `REQUEST` \| `INCIDENT` | what a request becomes |
| `title_template` | string \| null | `{{item}}`, `{{requester}}`, `{{<question key>}}`; `null` = "<Item> request" |
| `estimated_days` | integer \| null | |
| `published` | boolean | offered in the portal |
| `order` | integer | position in the catalog; default: the end |
| `requires_approval` | boolean | needs `approver_id` (an active agent) or `approval_stages` (else `422`) |
| `approver_id` | string \| null | single approver |
| `approval_stages` | `[{ approver_id } \| { group_id }]` | ordered stages; a group needs an active agent member. With stages, the stage-1 approver is mirrored into `approver_id` |
| `questions` | array | the request form, replaced as a whole (see below) |
| `visible_to_group_ids` | string[] | restricts the item to the members of these groups (see below); `[]` or left out on create = visible to everyone. Replaces the set; unknown ids are a `422` |

A question is `{ key, label, type, required?, options?, placeholder?, help?,
condition? }`. `key` (letters, digits, `_`, `-`) is unique in the form and names the
answer; `type` is `text`, `textarea`, `select`, `multiselect`, `number`, `date`,
`datetime`, `checkbox`, `urgency`, `asset` or `people`; `select` / `multiselect`
need `options`.

**Conditional questions**: `condition: { field, values }` shows the question — and
only then requires it — when the earlier `select`, `multiselect`, `checkbox` or
`urgency` question `field` is answered with one of `values` (any picked option for
a multiselect; `"true"` / `"false"` for a checkbox; `LOW` / `MEDIUM` / `HIGH` for
urgency). A condition on a question that is itself hidden hides it too. The portal
form, the server-side validation and the portal assistant all honour it, and the
answers to hidden questions are not stored. A condition that does not point at an
earlier choice question, or names an answer it does not offer, is a `422`.

```json
"questions": [
  { "key": "kind", "label": "Hardware or software?", "type": "select", "options": ["Hardware", "Software"], "required": true },
  { "key": "model", "label": "Which model?", "type": "text", "required": true, "condition": { "field": "kind", "values": ["Hardware"] } }
]
```

**Visibility per group**: with `visible_to_group_ids` set, only members of at least one of
those groups see the item and may request it; everyone else gets neither the card, the search
hit, the assistant's description nor the form. This is enforced on the server in the portal
list, the request page (`404` for non-members, and the page title does not reveal the name),
the search, the portal assistant and the order itself (`403` from the assistant's order
endpoint). Agents are not exempt in the portal: the rule is plain group membership. The console
catalog editor and this API are not affected, so a manager sees every item. Responses carry
`visible_to_group_ids` and `restricted`. `restricted: true` with an empty list means every
listed group was deleted: the item stays hidden from everybody (deleting a group never opens
an item up) until `visible_to_group_ids` is set again - `[]` lifts the restriction on purpose.
The upsert is idempotent: re-sending the same list writes nothing, and `meta.changed` names
`visible_to_group_ids` when it changed.

```bash
curl -X PUT "$BASE/api/v1/catalog-items/ref/catalog:new-employee" \n  -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \n  -d '{"name":"New employee","visible_to_group_ids":["<management group id>","<administration group id>"]}'
```

Deleting an item keeps the requests made from it with their answers.

#### Change templates

`GET /change-templates` (`q` name, `type`, `service_id`, `active=true|false`).
Fields: `name` (3–80, unique), `title` (3–200) and `type` (`STANDARD` \| `NORMAL`;
all three required on create), `summary`, `active`, `description`,
`reason`, `implementation_plan`, `rollback_plan`, `risk`, `priority`, `impact`,
`category_id`, `service_id`, `group_id`. A **STANDARD** template is pre-authorized
(changes made from it skip the CAB), so the template that results from a write must
have both plans (else `422` on `implementation_plan` / `rollback_plan`). Because that
pre-approval stands in for the CAB, writing an **active** STANDARD template (creating
or activating it, or changing its `type`, `risk`, `impact` or plans) needs a token
owned by a role that may approve changes of its risk: a manager for `LOW` and
`MEDIUM`, only an admin for `HIGH` (else `403`). The console applies the same rule. Deleting a
template keeps the changes made from it.

#### Contracts

`GET /contracts` (`q` name or number, `vendor_id`, `owner_id`, `status`, `type`,
`asset_id` = contracts covering it, `ends_before=YYYY-MM-DD`; ordered by end date).
Fields: `name` (2–200; required on create), `start_date` (YYYY-MM-DD or `null`;
optional: a contract recorded after the fact often has no known start, and it
is returned as `null`), `number`, `type` (`SUPPORT` default, `MAINTENANCE`, `LEASE`, `SUBSCRIPTION`,
`WARRANTY`, `SERVICE`, `OTHER`), `status` (`ACTIVE` default, `DRAFT`, `EXPIRED`,
`TERMINATED`), `vendor_id`, `owner_id` (receives the renewal reminder), `end_date`,
`cost`, `renewal_notice_days` (default 30), `auto_renew`, `notes`, and `asset_ids` —
the covered assets, replaced as a whole (each link and unlink is audited on the
contract and the asset). A known start date may not be after the end date (`422`;
with an unknown start there is nothing to compare). Renewal reminders and `expiry`
look at the end date only. Send `start_date: null` to clear a known start.
Responses add `vendor`, `owner`, `assets` and `expiry` (`NONE`, `OK`, `EXPIRING`
within the notice period, `EXPIRED`). Deleting a contract keeps its licenses,
without a contract.

### Lookups

`GET /categories` (`id`, `name`, `description`, `icon`, `color`, `parent_id`,
`group_id`, `archived`, `portal_hidden`; archived hidden unless
`include_archived=true`; `GET /categories/{id}` returns one). Categories are one
shared tree for tickets, problems, changes, catalog items, change templates and
articles — there are no separate change categories; a change takes one as
`category_id` on `POST` / `PATCH /changes` and is filtered by it on `GET /changes`. `GET /groups` (`id`,
`name`, `description`, `type`, `email`, `color`, `manager_id`, `auto_assign`, `import_ref`, `members` with `user_id` and `role`),
`GET /users` (`id`, `name`, `email`, `secondary_emails`, `role`, `active`, `service_account`,
`can_approve_changes`; `q` matches name, primary or secondary email, `role`,
`active=true|false|all`, `service_account=true|false`, paginated; `GET /users/{id}` returns one).

### SLAs and business calendars

SLAs and the business calendars their clock honours can be kept in step with another system over the API.
All writes need the `sla:write` scope and a token owned by a **MANAGER or ADMIN** (else `403`), like the
console's SLA settings, and are audited. Keys are snake_case; unknown keys are a `422`. Both resources can be
upserted idempotently by an origin reference with `PUT .../ref/{ref}` (`import_ref`): `201` when new, `200`
afterwards, an unchanged body writes nothing and no audit row, `meta.changed` lists what changed.

| SLA field | Type | Notes |
| --- | --- | --- |
| `name` | string, 2-80 | required on create; unique (a duplicate is a `409` with the existing `id`) |
| `response_mins`, `resolve_mins` | integer, 1-1000000 | required on create |
| `priority` | `LOW` \| `MEDIUM` \| `HIGH` \| `CRITICAL` \| null | the ticket priority this SLA is picked for |
| `description` | string \| null | |
| `business_calendar_id` / `business_calendar_ref` | string \| null | the calendar by id or by its `import_ref` (not both); null = the clock runs 24/7 |
| `escalation_policy_id` | string \| null | |
| `is_active` | boolean | `false` retires an SLA without deleting it |
| `import_ref` | string \| null | origin key, unique |

| Calendar field | Type | Notes |
| --- | --- | --- |
| `name` | string, 2-80 | required on create |
| `weekly_hours` | object | required on create; open windows per weekday `sun`..`sat`, e.g. `{"mon": [["09:00", "17:00"]]}`; a day left out is closed |
| `timezone` | IANA name | default `UTC`; an unknown name is a `422` |
| `holiday_region` | `DE` \| `DE-BW` ... `DE-TH` \| null | switches on generated public holidays (below); null removes the generated ones |
| `holidays` | array of `{ "date": "YYYY-MM-DD", "name": "…" }` | the **manual** holidays; sending it replaces the manual set, one entry per date |
| `import_ref` | string \| null | origin key, unique |

The response of a calendar lists its holidays sorted by date; each has `generated`, true for one computed from the region.

**Generated public holidays.** With `holiday_region` set (`DE` for the nationwide holidays, `DE-BE`, `DE-BY`, ... for
one federal state) the calendar holds the region's statutory holidays for the current and the following year,
Easter-dependent days included (Good Friday, Easter Monday, Ascension, Whit Monday, Corpus Christi, ...), and the
scheduler renews them every year. Names are the official German ones. Holidays that apply in only some
municipalities are not included; add them as manual holidays. A manual holiday on the same date wins over a
generated one; generated holidays cannot be removed one by one (`409`, `HOLIDAY_GENERATED`): clear the region or
override the date. Changing the region replaces the old region's holidays.

```bash
# a working-hours calendar with the holidays of one state, plus a manual day, and one manual day, upserted by reference
curl -X PUT "$BASE/api/v1/business-calendars/ref/hr:office" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Office hours", "timezone": "Europe/Berlin", "holiday_region": "DE-BE",
       "weekly_hours": {"mon": [["09:00", "17:00"]], "tue": [["09:00", "17:00"]], "wed": [["09:00", "17:00"]], "thu": [["09:00", "17:00"]], "fri": [["09:00", "15:00"]]},
       "holidays": [{"date": "2026-12-24", "name": "Heiligabend"}]}'
# -> { "data": { "id": "...", "holiday_region": "DE-BE", "holidays": [ { "date": "2026-01-01", "name": "Neujahr", "generated": true }, ... ] },
#      "meta": { "created": true, "changed": ["name", "timezone", "holiday_region", "weekly_hours", "holidays"] } }

# an SLA that uses it, by the calendar's reference
curl -X PUT "$BASE/api/v1/slas/ref/sla:gold" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json" \
  -d '{"name": "Gold", "priority": "HIGH", "response_mins": 30, "resolve_mins": 240, "business_calendar_ref": "hr:office"}'
```

`DELETE /slas/{id}` is refused with `409` while tickets or services point at the SLA, and `DELETE /business-calendars/{id}`
while SLAs use the calendar. The response counts them by kind and says what to do:

```json
{ "error": { "message": "The SLA is still referenced. Point those records at another SLA, then delete it.",
  "details": { "code": "SLA_IN_USE", "references": { "tickets": 12, "services": 2 }, "hint": "Nothing is removed automatically. ..." } } }
```

A calendar's holidays go with it. The console's delete buttons are unchanged and detach the references first.

### Groups

Groups can be created and maintained over the API, so a team layout can be set up from a script or kept in
step with another system. All writes need the `directory:write` scope and a token owned by a **MANAGER or ADMIN**
(else `403`), like the console's group admin, and are audited. Keys are snake_case; unknown keys are a `422`.
Group members are managed through `/groups/{id}/members`.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | string, 2-120 | required on create; unique (a duplicate is a `409` with the existing `id`) |
| `description` | string \| null | |
| `type` | `TEAM` \| `DEPARTMENT` \| `VENDOR` | default `TEAM` |
| `email` | string \| null | the group's shared mailbox |
| `color` | `#rrggbb` | default `#6366f1` |
| `manager_id` | string \| null | an active agent (AGENT, MANAGER, ADMIN); anything else is a `422` |
| `auto_assign` | `OFF` \| `ROUND_ROBIN` \| `LEAST_BUSY` | default `OFF` |
| `import_ref` | string \| null | origin key, unique; set on create or with `PATCH` (to adopt an existing group), `null` releases it |

```bash
# create
curl -X POST "$BASE/api/v1/groups" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"   -d '{"name": "Service Desk", "type": "DEPARTMENT", "auto_assign": "ROUND_ROBIN", "import_ref": "directory:service-desk"}'

# idempotent upsert by origin reference: 201 when new, 200 afterwards; an unchanged body writes nothing
curl -X PUT "$BASE/api/v1/groups/ref/directory:service-desk" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"   -d '{"name": "Service Desk", "description": "First line support"}'
# -> { "data": { "id": "...", "import_ref": "directory:service-desk", ... }, "meta": { "created": false, "changed": ["description"] } }

# edit (only the fields sent change; null clears)
curl -X PATCH "$BASE/api/v1/groups/$GROUP_ID" -H "Authorization: Bearer $TOKEN" -H "Content-Type: application/json"   -d '{"manager_id": "'$USER_ID'", "email": null}'
```

`DELETE /groups/{id}` is refused with `409` while anything still points at the group. The response lists
what, by kind, and says what to do:

```json
{ "error": { "message": "The group is still referenced. Point those records at another group (or clear their group), then delete it.",
  "details": { "code": "GROUP_IN_USE", "references": { "categories": 2, "open_tickets": 5 }, "hint": "Nothing is removed automatically. ..." } } }
```

The kinds are `categories`, `services`, `catalog_items` (routing team), `catalog_approval_stages`,
`catalog_visibility`, `open_tickets`, `open_problems`, `open_changes`, `active_assets`, `open_releases`,
`change_templates`, `recurring_tickets`, `on_call_schedules`, `freeze_windows` and `automation_rules`. Closed
tickets, problems and changes (and retired assets, finished releases) are not counted: they keep their
row and lose the group. The console's delete button applies the same check and refuses with the same counts and hint (as a message in the dialog) instead of clearing those links.
A deleted group takes its memberships with it.

`DELETE /categories/{id}` follows the same pattern: `409` with `details.code` `CATEGORY_IN_USE`,
`details.references` by kind (`subcategories`, `tickets`, `problems`, `changes`, `services`, `articles`,
`catalog_items`, `change_templates`, `recurring_tickets`, `automation_rules`) and `details.hint`. Unlike groups,
tickets, problems and changes count whatever their status, because the category is part of their history (the
console's delete applies the same rule). To retire a category, archive it instead
(`PATCH /categories/{id}` with `{"archived": true}`): it leaves the pickers and the portal, existing records keep it.

`import_ref` is also what a directory sync source refers to when it maps a directory group to a Servio group
([Directory group sync](modules.md#directory-group-sync)), so a group created here can be wired up without knowing its id.

### Secondary email addresses

`PATCH /users/{id}` replaces a person's secondary addresses — extra addresses inbound
mail is matched on (notifications keep going to `email`). It needs the `directory:write` scope
(the legacy `write` works too) and a token owned by an **ADMIN** (else `403`), like the console's people admin. The
body is strict snake_case:

```json
{ "secondary_emails": ["jane.alias@example.com", "jane@home.example"] }
```

The list replaces the current one (`[]` removes all; at most 10). A malformed
address or the person's own primary address is a `422`; an address that already
belongs to someone else, as primary or secondary address, is a `409` with the
address in `details.email`. Changes are audited on the user.

### Service accounts

A **service account** is a non-human account: an integration that files tickets through the API, a
break-glass admin, an automation admin. It is marked in the console (*People › Edit*) or with the same
`PATCH /users/{id}` (`directory:write`, token owned by an ADMIN):

```bash
curl -X PATCH "$BASE/api/v1/users/$USER_ID" -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" -d '{"service_account": true}'
# -> { "data": { "service_account": true, "can_approve_changes": false, ... } }
```

- `service_account` (boolean): the account **never receives email** - requester notices (received,
  resolved, closed), notifications, approval requests, replies and automatic answers. The one place mail
  leaves through drops service accounts from every recipient list (to, cc, bcc; primary and secondary
  addresses); a message nobody is left to receive is recorded as `SUPPRESSED` in Settings › Mail and not
  sent. A ticket that an integration files and resolves under its own account therefore produces no mail.
- `can_approve_changes` (boolean): the per-account switch for approving changes. `true` for people,
  `false` for service accounts. Marking an account as a service account turns it off, unmarking turns it
  back on; send both in one request to set them explicitly. Switching it **on for a service account** is a
  deliberate widening of its rights and needs an ADMIN token owner (this endpoint is admin-only anyway). It is
  meant for an automation account that owns its own changes and self-approves low-risk ones under the
  self-approval mode (Settings › Changes): such an account is seated only on changes it owns or requested,
  only as far as the mode allows, decides only its own seat (with the written justification a self-approval
  needs) and never joins the board of other people's changes. The role limits the risk it can approve: a
  MANAGER-role account cannot approve HIGH-risk changes. The edit is audited as "service account approval
  enabled / disabled". Email suppression is independent of this switch.

  ```bash
  curl -X PATCH "$BASE/api/v1/users/$USER_ID" -H "Authorization: Bearer $TOKEN" \
    -H "Content-Type: application/json" -d '{"can_approve_changes": true}'
  ```
- Fields left out stay as they are; unknown fields and an empty body are a `422`. Both fields are returned by
  `GET /users`, which also filters by `service_account`.
- Existing accounts are people (`service_account: false`, `can_approve_changes: true`): nothing changes until
  an admin marks an account. Effect on boards: see *Service accounts and approval boards* in
  [modules.md](./modules.md#changes).

### Built-in backup

`GET /system/backups/latest` reports the built-in backup ([backup.md](./backup.md)) so an
external monitor can alert on its age or failure. Agent tokens (AGENT, MANAGER, ADMIN) with the
`system:read` scope (or the legacy `read`); a USER token gets 403. Nothing about the backup files themselves (paths,
contents, error messages) is exposed, and there is no download. Starting a backup is not part of
the API (Settings › Backups or the command line).

| Field | Meaning |
| --- | --- |
| `status` | Newest run: `RUNNING`, `SUCCESS` (created and verified), `FAILED`, or `NONE` before the first run. |
| `trigger` | `SCHEDULE`, `MANUAL` (Back up now) or `CLI` (`scripts/backup/run.mjs`); null without a run. |
| `verified` | The newest run passed verification. |
| `started_at`, `finished_at`, `age_seconds` | Timing of the newest run; `age_seconds` counts from `finished_at`. |
| `size_bytes`, `database_bytes`, `uploads_bytes`, `uploads_files` | Sizes of the newest run (database copy plus uploads archive). |
| `name` | Backup directory name of the newest run. |
| `error_code` | Failure class of a failed run, else null: `database_missing`, `invalid_configuration`, `insufficient_space`, `verification_failed`, `timeout`, `process_failed`, `interrupted` or `backup_failed`. The full message (it names paths on the server) is shown only in Settings › Backups. |
| `last_success_at`, `last_success_age_seconds`, `last_success_size_bytes` | The newest **verified** backup: alert on its age. |
| `enabled`, `supported`, `schedule`, `timezone`, `next_run_at` | Configuration: scheduled backups on, database is SQLite, the schedule as entered (`HH:MM` or cron) and when it runs next. |

```bash
curl -s -H "Authorization: Bearer $TOKEN" https://servio.example.com/api/v1/system/backups/latest
# alert when .data.last_success_age_seconds > 93600 (daily backup + 2 h) or .data.status == "FAILED"
```

### Managing categories

`POST /categories` and `PATCH /categories/{id}` need a token whose owner is a
**MANAGER or ADMIN** (else `403`), like the console's category admin. Keys are
snake_case; unknown keys are a `422`.

| Field | Type | Notes |
| --- | --- | --- |
| `name` | string, 2–120 | required on create |
| `description`, `icon` | string \| null | `icon` is a lucide icon name |
| `color` | `#rrggbb` | default `#64748b` |
| `parent_id` | string \| null | `null` = top level; a parent that would put the category under itself is a `422` |
| `group_id` | string \| null | the team that handles it, and the default group of tickets created through the API |
| `portal_hidden` | boolean | staff-only (monitoring, security alerts): the portal does not offer it, and catalog items filed under it are not listed there |
| `archived` | boolean | hidden from pickers and the portal; existing records keep it |

A name already used under the same parent is a `409` with the existing category's
`id` in `details`, so a script can create-or-find its categories. `PATCH` changes
only the fields sent. Both write an audit row.

---

## OpenAPI spec

`GET /api/v1/openapi` serves an OpenAPI 3.1 document
([`app/api/v1/openapi/route.ts`](../app/api/v1/openapi/route.ts)). For the ticket
and asset read paths it is hand-written: minimal `Ticket` and `Asset` schemas. The attachment paths describe their `multipart/form-data`
body and the `Attachment` shape by hand. For the ITSM paths (changes, problems, comments, services,
lookups) the request bodies are generated from the same Zod schemas the handlers
validate with (`z.toJSONSchema`), so they cannot drift; responses are described in
prose. Every operation carries its resource scope in `x-required-scope` and the
scopes that satisfy it as alternative `security` requirements (`bearerAuth:
["tickets:write"]`, `["write"]`, `["admin"]`; OpenAPI 3.1 allows role names for a
non-OAuth scheme). Both come from [`requiredScope`](../lib/api-scopes.ts), the rule
the route test holds every handler to. This page is the authoritative reference.

---

## curl examples

The seed data ([`prisma/seed.ts`](../prisma/seed.ts)) creates a demo token named
**"Demo integration token"** owned by `admin@servio.dev` with scopes `read,write`:

```
servio_demo_pat_0123456789abcdef
```

> Development only. This token exists purely to make the API explorable after
> seeding — never rely on it in production. The Docker entrypoint runs the seed once
> per data volume (`/data/.seeded`, [`docker/entrypoint.sh`](../docker/entrypoint.sh)),
> so a fresh container install also contains this token and its admin owner: revoke
> it under **Settings › API Tokens**.

```bash
BASE=http://localhost:3000/api/v1
TOKEN=servio_demo_pat_0123456789abcdef

# API index (no auth)
curl -s $BASE

# Running version (any token)
curl -s -H "Authorization: Bearer $TOKEN" $BASE/health

# List open, high-priority tickets, page 1
curl -s "$BASE/tickets?status=open&priority=HIGH&per_page=10" \
  -H "Authorization: Bearer $TOKEN"

# Get one ticket
curl -s "$BASE/tickets/1" -H "Authorization: Bearer $TOKEN"

# Create a ticket
curl -s -X POST "$BASE/tickets" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"VPN is down","type":"INCIDENT","priority":"HIGH"}'

# Monitoring alert: one open ticket per key (repeat = 200 + internal note)
curl -s -X POST "$BASE/tickets" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"title":"Disk full on pc-042","description":"95% on /var","external_ref":"zabbix:event:12345","on_duplicate":"comment"}'

# Monitoring recovery: resolve the open ticket for the key
curl -s -X POST "$BASE/tickets/ref/zabbix:event:12345/resolve" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"resolution_note":"Recovered: 60% on /var","resolution_code":"FIXED"}'

# Transition a ticket (agent token)
curl -s -X PATCH "$BASE/tickets/1" \
  -H "Authorization: Bearer $TOKEN" \
  -H "Content-Type: application/json" \
  -d '{"status":"IN_PROGRESS"}'

# Search assets
curl -s "$BASE/assets?type=LAPTOP&q=dev" -H "Authorization: Bearer $TOKEN"

# List services and their SLAs
curl -s "$BASE/services" -H "Authorization: Bearer $TOKEN"

# Attach a file to change 8, list the change's files, download one
curl -s -X POST "$BASE/changes/8/attachments" \
  -H "Authorization: Bearer $TOKEN" -F "file=@evidence.pdf"
curl -s "$BASE/changes/8/attachments" -H "Authorization: Bearer $TOKEN"
curl -s -OJ "$BASE/changes/8/attachments/<attachment_id>" -H "Authorization: Bearer $TOKEN"
```

---

## Internal (non-`/api/v1`) endpoints

These routes exist but are **not** part of the public REST API. They are used by the
app UI, authenticate via the **session cookie** (not Bearer tokens), and are not
versioned or guaranteed stable:

| Route | Purpose | File |
| --- | --- | --- |
| `GET /api/search?q=…` | Global spotlight search across tickets, problems, changes, assets, people, services (`AGENT`+; `403` for `USER` sessions) | [`app/api/search/route.ts`](../app/api/search/route.ts) |
| `GET /api/portal/search?q=…` | Portal search for end users: published public articles, published catalog items and the caller's own tickets | [`app/api/portal/search/route.ts`](../app/api/portal/search/route.ts) |
| `GET /api/ai/triage?ticketId=…` | Sable's inline triage suggestion for a ticket (session user, rate-limited by `AI_RATE_LIMIT`). A route handler rather than a Server Action so it does not block the agent's other actions. | [`app/api/ai/triage/route.ts`](../app/api/ai/triage/route.ts) |
| `POST /api/dashboard/widget` | Computes one dashboard widget on demand for the editor's live preview (`AGENT`+) | [`app/api/dashboard/widget/route.ts`](../app/api/dashboard/widget/route.ts) |
| `GET /api/maintenance` | **Public.** Whether maintenance mode is on (`{ "active": false }` otherwise); the maintenance page polls it | [`app/api/maintenance/route.ts`](../app/api/maintenance/route.ts) |
| `GET` / `POST /api/auth/*` | Auth.js handlers (sign-in, callbacks, session) | [`app/api/auth/[...nextauth]/route.ts`](../app/api/auth/[...nextauth]/route.ts) |
| `GET /api/export?type=…` | CSV export. `type=tickets` (AGENT+) exports the ticket list; `type=audit` (ADMIN, honours the viewer's filters) exports the audit log. Returns a `text/csv` download. | [`app/api/export/route.ts`](../app/api/export/route.ts) |
| `POST /api/files/upload` | Attachment upload (session only, never Bearer). `multipart/form-data` with a `file` and at most one target (`ticketId`, `commentId`, `articleId`, `aiProjectId`, `changeId`, `problemId`, `assetId` or `licenseId`); no target stages the file for a later form submit. The per-file cap is `MAX_UPLOAD_MB`. Errors: `401`, `413` (too large), `415` (not multipart, or type / extension / magic bytes not allowed), `422` (no file, empty file, unparsable body, bad target), `429` (`USER`-role accounts only, `UPLOAD_RATE_LIMIT`), plus `400` / `404` / `409` when the target or the store refuses it. | [`app/api/files/upload/route.ts`](../app/api/files/upload/route.ts) |
| `GET /api/files/{id}` | Attachment download | [`app/api/files/[id]/route.ts`](../app/api/files/[id]/route.ts) |
| `GET /api/files/{id}/preview` | Rendered HTML preview of an attachment for the lightbox (files above 25 MB fall back to download) | [`app/api/files/[id]/preview/route.ts`](../app/api/files/[id]/preview/route.ts) |
| `GET /api/files/{id}/pdf` | Office document → PDF preview via Gotenberg (`GOTENBERG_URL`); `204` when the file is not convertible or Gotenberg is not configured or fails | [`app/api/files/[id]/pdf/route.ts`](../app/api/files/[id]/pdf/route.ts) |
| `POST /api/assistant/chat` | Console **Sable** streaming chat turn (`AGENT`+). Consumes the assistant-ui / `useChat` `messages[]` body (plus `conversationId` and optional `context`), rebuilds history server-side from the DB, and streams the reply as an AI SDK UI message stream (`toUIMessageStreamResponse`; the `claude-code` provider is buffered into one uniform stream). `propose_*` tool calls ride back as message metadata for the approve-first cards. | [`app/api/assistant/chat/route.ts`](../app/api/assistant/chat/route.ts) |
| `GET` / `DELETE /api/assistant/chat/{conversationId}/stream` | Console **Sable** running answers (`AGENT`+, own conversations only). `GET` rejoins an answer still streaming (replay so far, then live; `204` when none runs), `DELETE` is the Stop button (`204` stopped, `404` nothing of yours running). The POST run outlives its request; see [ai.md](ai.md#the-streaming-route). | [`app/api/assistant/chat/[id]/stream/route.ts`](../app/api/assistant/chat/[id]/stream/route.ts) |
| `POST /api/portal/assistant` | Portal self-service **Sable** turn (`USER`-scoped, ephemeral — the assistant-ui runtime holds the transcript). Consumes the assistant-ui / `useChat` `messages[]` body and streams the reply as an AI SDK UI message stream (same engine as the console); `propose_*` drafts stream as tool results the portal renders as confirm-to-create ticket/service/comment cards (confirmed via the create endpoint below). | [`app/api/portal/assistant/route.ts`](../app/api/portal/assistant/route.ts) |
| `POST /api/portal/assistant/create` | Confirms and creates the portal assistant's proposed ticket/service/comment. | [`app/api/portal/assistant/create/route.ts`](../app/api/portal/assistant/create/route.ts) |

Do not build integrations against these — use `/api/v1`. While maintenance mode is
active, non-admin sessions get `503` from all of them except `/api/auth/*` and
`/api/maintenance` (see the status codes above).
