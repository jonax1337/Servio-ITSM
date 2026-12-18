/**
 * OIDC access tokens as an optional second Bearer type of the REST API, next to
 * personal access tokens. A trusted gateway exchanges a signed-in user's token
 * at the identity provider (OAuth 2.0 Token Exchange, RFC 8693) for an access
 * token whose audience is Servio, and calls /api/v1 as that user. The guard in
 * lib/api.ts maps the verified token to an existing Servio account.
 *
 * Configuration (off unless the audience is set):
 *
 *   AUTH_OIDC_API_AUDIENCE  the audience (`aud`) Servio requires in the token.
 *   AUTH_OIDC_API_ISSUER    the issuer to trust; defaults to AUTH_OIDC_ISSUER,
 *                           the one the web sign-in uses.
 *
 * Verification: signature against the issuer's JWKS (discovered from
 * /.well-known/openid-configuration, cached by jose and refetched on an unknown
 * `kid`), asymmetric algorithms only, exact `iss`, `aud` containing the
 * audience, `exp`/`nbf`/`iat` with a small leeway, and an access-token type.
 */
import { createRemoteJWKSet, errors, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { PAT_PREFIX } from "@/lib/token-rules";

/** The Auth.js provider id of the web sign-in; its accounts carry the IdP's `sub`. */
export const OIDC_PROVIDER_ID = "oidc";

/** Asymmetric algorithms only: never `none`, never a shared-secret HS*. */
export const OIDC_API_ALGORITHMS = ["RS256", "ES256", "PS256"];

/** Leeway for `exp`, `nbf` and `iat`, in seconds. */
export const OIDC_API_CLOCK_TOLERANCE_S = 30;

const DISCOVERY_TIMEOUT_MS = 5_000;
/** How long a failed discovery is remembered before the next request tries again. */
const DISCOVERY_RETRY_MS = 30_000;

export type OidcApiConfig = {
  issuer: string;
  audience: string;
  /** The web sign-in's client id: a token meant only for it is an ID token, not an API token. */
  loginClientId: string | null;
  /**
   * Whether the token's `sub` is the one Servio stored at web sign-in. Only when
   * the API trusts the sign-in issuer: another issuer's `sub` lives in another namespace.
   */
  subMatchesLogin: boolean;
};

/** The OIDC access-token config from the environment, or null when it is off. Throws when it is set but unusable. */
export function oidcApiConfig(env: Record<string, string | undefined> = process.env): OidcApiConfig | null {
  const audience = env.AUTH_OIDC_API_AUDIENCE?.trim();
  if (!audience) return null;
  const loginIssuer = env.AUTH_OIDC_ISSUER?.trim() || null;
  const issuer = env.AUTH_OIDC_API_ISSUER?.trim() || loginIssuer;
  if (!issuer) throw new Error("AUTH_OIDC_API_AUDIENCE is set, but neither AUTH_OIDC_API_ISSUER nor AUTH_OIDC_ISSUER is");
  if (!/^https?:\/\//i.test(issuer) || !URL.canParse(issuer)) throw new Error("The OIDC API issuer must be an http(s) URL");
  return {
    issuer,
    audience,
    loginClientId: env.AUTH_OIDC_ID?.trim() || null,
    subMatchesLogin: issuer === loginIssuer,
  };
}

// The signature segment may be empty so that an unsigned (`alg: none`) JWT is refused by the verifier as such.
const JWT_SHAPE = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]*$/;

/** Whether a Bearer value is a compact JWT rather than a personal access token. */
export function looksLikeJwt(raw: string): boolean {
  return !raw.startsWith(PAT_PREFIX) && JWT_SHAPE.test(raw);
}

/** Why a token was refused, short enough to show the client. */
export type OidcTokenRejection = "expired" | "invalid";

export type OidcTokenResult = { claims: JWTPayload & { sub: string } } | { rejected: OidcTokenRejection };

const ACCESS_TOKEN_HEADER_TYPES = ["at+jwt", "application/at+jwt"];

/**
 * Whether the token is an access token. Keycloak-style IdPs stamp a `typ` claim
 * (`Bearer` for access, `ID`/`Refresh` otherwise); RFC 9068 tokens carry the
 * header `typ: at+jwt`. Anything typed otherwise is refused. A token addressed
 * only to the web sign-in's client must say positively that it is an access
 * token, else an ID token of an IdP without these markers would pass.
 */
function isAccessToken(claims: JWTPayload, headerTyp: string | undefined, config: OidcApiConfig): boolean {
  const claimTyp = typeof claims.typ === "string" ? claims.typ.toLowerCase() : undefined;
  const header = headerTyp?.toLowerCase();
  if (claimTyp !== undefined && claimTyp !== "bearer") return false;
  if (header !== undefined && header !== "jwt" && !ACCESS_TOKEN_HEADER_TYPES.includes(header)) return false;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  const onlyLoginClient = config.loginClientId !== null && audiences.every((a) => a === config.loginClientId);
  const markedAccess = claimTyp === "bearer" || (header !== undefined && ACCESS_TOKEN_HEADER_TYPES.includes(header));
  return !onlyLoginClient || markedAccess;
}

/** Verify a compact JWT as an access token of the configured issuer for the configured audience. */
export async function verifyOidcAccessToken(raw: string, config: OidcApiConfig): Promise<OidcTokenResult> {
  try {
    const keys = await issuerKeys(config.issuer);
    const { payload, protectedHeader } = await jwtVerify(raw, keys, {
      issuer: config.issuer,
      audience: config.audience,
      algorithms: OIDC_API_ALGORITHMS,
      clockTolerance: OIDC_API_CLOCK_TOLERANCE_S,
      requiredClaims: ["exp", "sub"],
    });
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.iat === "number" && payload.iat > now + OIDC_API_CLOCK_TOLERANCE_S) return refuse("iat in the future");
    if (typeof payload.sub !== "string" || !payload.sub) return refuse("no sub");
    if (!isAccessToken(payload, protectedHeader.typ, config)) return refuse("not an access token");
    return { claims: { ...payload, sub: payload.sub } };
  } catch (err) {
    if (err instanceof errors.JWTExpired) return { rejected: "expired" };
    return refuse(err instanceof errors.JOSEError ? err.code : (err as Error).message);
  }
}

function refuse(detail: string): { rejected: OidcTokenRejection } {
  // The detail stays in the server log; the client only learns "invalid".
  console.warn(`[api] OIDC access token refused: ${detail}`);
  return { rejected: "invalid" };
}

type Discovery = { keys: JWTVerifyGetKey } | { failedAt: number; error: Error };
const discoveries = new Map<string, Promise<Discovery>>();

/** The issuer's JWKS, discovered once per issuer; a failed discovery is retried after DISCOVERY_RETRY_MS. */
async function issuerKeys(issuer: string): Promise<JWTVerifyGetKey> {
  let pending = discoveries.get(issuer);
  const known = pending && (await pending);
  if (!known || ("failedAt" in known && Date.now() - known.failedAt > DISCOVERY_RETRY_MS)) {
    pending = discover(issuer);
    discoveries.set(issuer, pending);
  }
  const result = await pending!;
  if ("error" in result) throw result.error;
  return result.keys;
}

async function discover(issuer: string): Promise<Discovery> {
  try {
    const url = `${issuer.replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const res = await fetch(url, { signal: AbortSignal.timeout(DISCOVERY_TIMEOUT_MS), redirect: "error" });
    if (!res.ok) throw new Error(`OIDC discovery failed with HTTP ${res.status}`);
    const doc = (await res.json()) as { issuer?: unknown; jwks_uri?: unknown };
    if (doc.issuer !== issuer) throw new Error("OIDC discovery names a different issuer");
    if (typeof doc.jwks_uri !== "string" || !URL.canParse(doc.jwks_uri)) throw new Error("OIDC discovery has no jwks_uri");
    const jwksUrl = new URL(doc.jwks_uri);
    if (jwksUrl.protocol !== "https:" && new URL(issuer).protocol === "https:") throw new Error("OIDC jwks_uri is not https");
    return { keys: createRemoteJWKSet(jwksUrl, { timeoutDuration: DISCOVERY_TIMEOUT_MS }) };
  } catch (err) {
    return { failedAt: Date.now(), error: err as Error };
  }
}

/** Forget discovered issuers and their keys (tests). */
export function resetOidcApiKeys() {
  discoveries.clear();
}
