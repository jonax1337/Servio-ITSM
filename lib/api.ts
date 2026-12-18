import { createHash } from "node:crypto";
import { NextResponse } from "next/server";
import bcrypt from "bcryptjs";
import { db } from "@/lib/db";
import { checkApiRate } from "@/lib/rate-limit";
import { parseStoredScopes, scopeGrants, type ResourceScope } from "@/lib/api-scopes";
import {
  looksLikeJwt,
  OIDC_PROVIDER_ID,
  oidcApiConfig,
  verifyOidcAccessToken,
  type OidcApiConfig,
  type OidcTokenRejection,
} from "@/lib/api-oidc";
import { isEmailVerified } from "@/lib/oidc-link";
import { TOKEN_PRESETS } from "@/lib/token-rules";

// A pre-computed bcrypt hash of a fixed dummy string. When no token matches the
// presented prefix we still run one bcrypt.compare against this so the failure
// path costs roughly the same as a real single-candidate verify — this keeps
// timing constant and avoids leaking "prefix exists" via response latency.
const DUMMY_HASH = "$2b$10$sxF5LralJ4wtjwA8f2Vi5OEU6oR8u52rCQmM0SLzreIDJadPuJf6m";

/** How the request authenticated: a personal access token, or an OIDC access token of the identity provider. */
export type ApiAuthMethod = "pat" | "oidc_token";

export type ApiPrincipal = {
  /** The personal access token used; null for an OIDC access token. */
  tokenId: string | null;
  userId: string;
  scopes: string[];
  /** Acting user's role — used to scope object access (agents see all). */
  role: string;
  authMethod: ApiAuthMethod;
};

/** Agents (AGENT/MANAGER/ADMIN) may act org-wide; USERs are scoped to their own objects. */
const AGENT_RANK: Record<string, number> = { USER: 0, AGENT: 1, MANAGER: 2, ADMIN: 3 };
export function principalIsAgent(principal: ApiPrincipal) {
  return (AGENT_RANK[principal.role] ?? 0) >= AGENT_RANK.AGENT;
}

/** The raw Bearer value of a request, or null. */
function bearerValue(req: Request): string | null {
  const match = (req.headers.get("authorization") ?? "").match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

type Authentication = { principal: ApiPrincipal } | { rejected: "pat" } | { rejected: "oidc"; reason: OidcTokenRejection | "unknown_user" };

/** Authenticate a request via `Authorization: Bearer <token>`. */
export async function authenticateApi(req: Request): Promise<ApiPrincipal | null> {
  const result = await authenticate(req);
  return "principal" in result ? result.principal : null;
}

/**
 * A JWT goes to the OIDC verifier when that is configured (lib/api-oidc.ts);
 * everything else, and every JWT while it is off, takes the PAT path.
 */
async function authenticate(req: Request): Promise<Authentication> {
  const raw = bearerValue(req);
  if (!raw) return { rejected: "pat" };
  const oidc = enabledOidcConfig();
  if (oidc && looksLikeJwt(raw)) return authenticateOidc(raw, oidc);
  const principal = await authenticatePat(raw);
  return principal ? { principal } : { rejected: "pat" };
}

async function authenticatePat(raw: string): Promise<ApiPrincipal | null> {
  // Look up ONLY by exact prefix. A miss fails immediately — we never fall back
  // to scanning + bcrypt-comparing every active token (that turned any bad
  // token into an O(N) bcrypt DoS). To keep the timing of a prefix-miss close
  // to a prefix-hit, we still burn one bcrypt compare before returning.
  const pool = await db.apiToken.findMany({
    where: { revoked: false, prefix: raw.slice(0, 18) },
  });
  if (!pool.length) {
    await bcrypt.compare(raw, DUMMY_HASH);
    return null;
  }

  for (const t of pool) {
    if (t.expiresAt && t.expiresAt.getTime() < Date.now()) continue;
    if (await bcrypt.compare(raw, t.tokenHash)) {
      // Resolve the acting user; reject tokens whose owner is deactivated.
      const user = await db.user.findUnique({
        where: { id: t.userId },
        select: { isActive: true, role: true },
      });
      if (!user || !user.isActive) return null;
      await db.apiToken.update({
        where: { id: t.id },
        data: { lastUsedAt: new Date() },
      });
      return {
        tokenId: t.id,
        userId: t.userId,
        scopes: parseStoredScopes(t.scopes),
        role: user.role,
        authMethod: "pat",
      };
    }
  }
  return null;
}

let oidcMisconfigLogged = false;

/** The OIDC access-token config, or null when it is off or misconfigured (logged once). */
function enabledOidcConfig(): OidcApiConfig | null {
  try {
    return oidcApiConfig();
  } catch (err) {
    if (!oidcMisconfigLogged) console.error(`[api] OIDC access tokens disabled: ${(err as Error).message}`);
    oidcMisconfigLogged = true;
    return null;
  }
}

async function authenticateOidc(raw: string, config: OidcApiConfig): Promise<Authentication> {
  const verified = await verifyOidcAccessToken(raw, config);
  if ("rejected" in verified) return { rejected: "oidc", reason: verified.rejected };
  const user = await oidcTokenUser(verified.claims, config);
  if (!user || !user.isActive) return { rejected: "oidc", reason: "unknown_user" };
  return {
    principal: {
      tokenId: null,
      userId: user.id,
      // The role's full rights, as a PAT of this owner could at most hold (lib/token-rules.ts).
      scopes: [...(user.role === "ADMIN" ? TOKEN_PRESETS.admin : TOKEN_PRESETS.write)],
      role: user.role,
      authMethod: "oidc_token",
    },
  };
}

const oidcUserSelect = { id: true, isActive: true, role: true } as const;

/**
 * The existing account an OIDC access token belongs to: the one the web sign-in
 * linked to the token's `sub`, else the account with the token's email when the
 * IdP asserts `email_verified` and that account has no SSO identity of its own
 * (one with an identity belongs to that identity's `sub`). Never creates one.
 */
async function oidcTokenUser(claims: { sub: string; email?: unknown; email_verified?: unknown }, config: OidcApiConfig) {
  if (config.subMatchesLogin) {
    const account = await db.account.findUnique({
      where: { provider_providerAccountId: { provider: OIDC_PROVIDER_ID, providerAccountId: claims.sub } },
      select: { user: { select: oidcUserSelect } },
    });
    if (account) return account.user;
  }
  const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
  if (!email || !isEmailVerified(claims)) return null;
  const user = await db.user.findUnique({
    where: { email },
    select: { ...oidcUserSelect, accounts: { where: { provider: OIDC_PROVIDER_ID }, select: { id: true }, take: 1 } },
  });
  if (!user || (config.subMatchesLogin && user.accounts.length)) return null;
  return user;
}

const OIDC_REJECTION_TEXT: Record<OidcTokenRejection | "unknown_user", string> = {
  expired: "The access token has expired.",
  invalid: "The access token is not valid for this API.",
  unknown_user: "The access token belongs to no active Servio account.",
};

function oidcRejection(reason: OidcTokenRejection | "unknown_user") {
  return NextResponse.json(
    { error: { message: OIDC_REJECTION_TEXT[reason] } },
    { status: 401, headers: { ...corsHeaders(), "WWW-Authenticate": 'Bearer error="invalid_token"' } },
  );
}

/** Whether the token may use an endpoint that needs `scope` (see lib/api-scopes.ts). */
export function hasScope(principal: ApiPrincipal, scope: ResourceScope) {
  return scopeGrants(principal.scopes, scope);
}

/**
 * Validate a ticket assignee before writing it. An assignee must be an existing,
 * active AGENT (or higher) and — when the ticket has a group — a member of that
 * group. Returns null when valid, or a human-readable reason otherwise. Callers
 * should surface a 422 rather than letting a bad FK bubble up as a 500.
 */
export async function validateTicketAssignee(
  assigneeId: string,
  groupId: string | null,
): Promise<string | null> {
  const user = await db.user.findUnique({
    where: { id: assigneeId },
    select: { isActive: true, role: true },
  });
  if (!user) return "assigneeId does not reference an existing user.";
  if (!user.isActive) return "assigneeId references a deactivated user.";
  if ((AGENT_RANK[user.role] ?? 0) < AGENT_RANK.AGENT)
    return "assigneeId must reference an agent.";
  if (groupId) {
    const member = await db.groupMember.findUnique({
      where: { groupId_userId: { groupId, userId: assigneeId } },
      select: { userId: true },
    });
    if (!member) return "assigneeId must be a member of the ticket's group.";
  }
  return null;
}

// Bearer-token APIs don't use cookies, so cross-origin browser access is not
// needed by default. CORS stays CLOSED unless API_CORS_ORIGIN is explicitly
// configured: no Access-Control-* headers are emitted, making the API
// same-origin-only. Set an exact origin to opt a browser client in.
function corsHeaders(): Record<string, string> {
  const origin = process.env.API_CORS_ORIGIN?.trim();
  if (!origin) return {};
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET, POST, PUT, PATCH, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
  };
}

export function ok(data: unknown, init?: { status?: number; meta?: unknown }) {
  return NextResponse.json(
    init?.meta !== undefined ? { data, meta: init.meta } : { data },
    { status: init?.status ?? 200, headers: corsHeaders() },
  );
}

export function apiError(status: number, message: string, details?: unknown) {
  return NextResponse.json({ error: { message, details } }, { status, headers: corsHeaders() });
}

export function preflight() {
  return new NextResponse(null, { status: 204, headers: corsHeaders() });
}

/** Best-effort client IP from proxy headers (single-node deploy). */
function clientIp(req: Request): string {
  const fwd = req.headers.get("x-forwarded-for");
  if (fwd) return fwd.split(",")[0].trim();
  return req.headers.get("x-real-ip")?.trim() || "unknown";
}

/**
 * Standard auth guard used by every protected route. `scope` is the resource
 * scope the handler needs; the legacy `read`/`write`/`admin` scopes satisfy it
 * as described in lib/api-scopes.ts.
 */
export async function guard(
  req: Request,
  scope: ResourceScope,
): Promise<{ principal: ApiPrincipal } | { response: NextResponse }> {
  const auth = await authenticatedPrincipal(req);
  if ("response" in auth) return auth;
  if (!hasScope(auth.principal, scope)) {
    return { response: apiError(403, `This token lacks the '${scope}' scope.`, { required_scope: scope }) };
  }
  return auth;
}

/** The token's principal, whatever its scopes (rate limited like `guard`), or the 401/429 response. */
export async function authenticatedPrincipal(req: Request): Promise<{ principal: ApiPrincipal } | { response: NextResponse }> {
  // Throttle the Bearer entry point before doing any DB work. Key by the raw
  // token when present (so one noisy token can't exhaust the shared IP bucket),
  // else by client IP for unauthenticated/malformed requests.
  const raw = bearerValue(req);
  const rateKey = raw ? rateKeyFor(raw) : `ip:${clientIp(req)}`;
  const limited = checkApiRate(rateKey);
  if (limited) {
    const retryAfter = Math.ceil(limited.retryAfterMs / 1000);
    return {
      response: NextResponse.json(
        { error: { message: "Rate limit exceeded. Slow down and retry later." } },
        { status: 429, headers: { ...corsHeaders(), "Retry-After": String(retryAfter) } },
      ),
    };
  }

  const result = await authenticate(req);
  if ("principal" in result) return result;
  if (result.rejected === "oidc") return { response: oidcRejection(result.reason) };
  return {
    response: apiError(401, "Missing or invalid API token. Send 'Authorization: Bearer <token>'."),
  };
}

/**
 * A PAT is keyed by its stored prefix. Every JWT starts with the same encoded
 * header, so a JWT is keyed by a digest of the whole value instead.
 */
function rateKeyFor(raw: string): string {
  if (looksLikeJwt(raw)) return `j:${createHash("sha256").update(raw).digest("hex").slice(0, 32)}`;
  return `t:${raw.slice(0, 18)}`;
}

export function paginate(searchParams: URLSearchParams) {
  const page = Math.max(1, parseInt(searchParams.get("page") ?? "1", 10) || 1);
  const perPage = Math.min(100, Math.max(1, parseInt(searchParams.get("per_page") ?? "25", 10) || 25));
  return { page, perPage, skip: (page - 1) * perPage, take: perPage };
}

export function pageMeta(page: number, perPage: number, total: number) {
  return { page, per_page: perPage, total, total_pages: Math.max(1, Math.ceil(total / perPage)) };
}
