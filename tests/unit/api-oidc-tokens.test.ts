import bcrypt from "bcryptjs";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey, type JWK, type JWTPayload } from "jose";
import { looksLikeJwt, oidcApiConfig, resetOidcApiKeys } from "@/lib/api-oidc";

/**
 * OIDC access tokens as REST API Bearer tokens (lib/api-oidc.ts, lib/api.ts): verification against
 * a mocked issuer (discovery + JWKS served by a stubbed fetch, keys generated here, no network), the
 * mapping to an existing account, the role's scopes, the 401 shape, and that PATs are unaffected.
 */

const ISSUER = "https://idp.example.com/realms/example";
const AUDIENCE = "servio-api";
const LOGIN_CLIENT = "servio-web";
const PAT = "servio_pat_oidctest_0123456789abcdef";

type User = { id: string; email: string; role: string; isActive: boolean; oidcSub?: string };
const world = vi.hoisted(() => ({
  users: [] as User[],
  patHash: "",
  patUser: "pat-owner",
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/rate-limit", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/rate-limit")>()),
  checkApiRate: () => null,
}));
vi.mock("@/lib/db", () => {
  const pick = (u: User) => ({ id: u.id, role: u.role, isActive: u.isActive });
  return {
    db: {
      account: {
        findUnique: async ({ where }: { where: { provider_providerAccountId: { provider: string; providerAccountId: string } } }) => {
          const key = where.provider_providerAccountId;
          const user = key.provider === "oidc" ? world.users.find((u) => u.oidcSub === key.providerAccountId) : undefined;
          return user ? { user: pick(user) } : null;
        },
      },
      user: {
        findUnique: async ({ where }: { where: { id?: string; email?: string } }) => {
          const user = world.users.find((u) => (where.id ? u.id === where.id : u.email === where.email));
          return user ? { ...pick(user), accounts: user.oidcSub ? [{ id: "acc" }] : [] } : null;
        },
      },
      apiToken: {
        findMany: async ({ where }: { where: { prefix: string } }) =>
          where.prefix === PAT.slice(0, 18)
            ? [{ id: "tok", userId: world.patUser, tokenHash: world.patHash, scopes: "tickets:read", expiresAt: null }]
            : [],
        update: async () => ({}),
      },
    },
  };
});

const { authenticatedPrincipal, guard } = await import("@/lib/api");

type Key = { kid: string; privateKey: CryptoKey; jwk: JWK };
let signing: Key;
let rotated: Key;
let stranger: Key;
let published: JWK[];
const fetchMock = vi.fn();

async function newKey(kid: string, alg: "RS256" | "ES256" = "RS256"): Promise<Key> {
  const { privateKey, publicKey } = await generateKeyPair(alg);
  return { kid, privateKey, jwk: { ...(await exportJWK(publicKey)), kid, alg, use: "sig" } };
}

function json(body: unknown) {
  return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
}

function serveIssuer(discoveryIssuer = ISSUER) {
  fetchMock.mockImplementation(async (input: string | URL | Request) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return json({ issuer: discoveryIssuer, jwks_uri: `${ISSUER}/protocol/openid-connect/certs` });
    }
    if (url === `${ISSUER}/protocol/openid-connect/certs`) return json({ keys: published });
    return new Response("not found", { status: 404 });
  });
}

const now = () => Math.floor(Date.now() / 1000);

async function token(claims: JWTPayload = {}, opts: { key?: Key; alg?: string; typ?: string } = {}) {
  const key = opts.key ?? signing;
  const payload = {
    iss: ISSUER, aud: AUDIENCE, sub: "sub-agent", iat: now(), exp: now() + 300,
    typ: "Bearer", email: "agent@example.com", email_verified: true, ...claims,
  };
  return new SignJWT(payload)
    .setProtectedHeader({ alg: opts.alg ?? "RS256", kid: key.kid, ...(opts.typ ? { typ: opts.typ } : {}) })
    .sign(key.privateKey);
}

function b64url(value: unknown) {
  return Buffer.from(JSON.stringify(value)).toString("base64url");
}

function request(bearer: string) {
  return new Request("http://localhost/api/v1/tickets", { headers: { authorization: `Bearer ${bearer}` } });
}

async function authenticate(bearer: string) {
  const result = await authenticatedPrincipal(request(bearer));
  if ("principal" in result) return { principal: result.principal, status: 200, wwwAuthenticate: null, message: "" };
  const body = (await result.response.json()) as { error: { message: string } };
  return {
    principal: null,
    status: result.response.status,
    wwwAuthenticate: result.response.headers.get("www-authenticate"),
    message: body.error.message,
  };
}

beforeAll(async () => {
  signing = await newKey("key-1");
  rotated = await newKey("key-2", "ES256");
  stranger = await newKey("key-1");
  world.patHash = bcrypt.hashSync(PAT, 4);
});

beforeEach(() => {
  process.env.AUTH_OIDC_ISSUER = ISSUER;
  process.env.AUTH_OIDC_ID = LOGIN_CLIENT;
  process.env.AUTH_OIDC_API_AUDIENCE = AUDIENCE;
  delete process.env.AUTH_OIDC_API_ISSUER;
  world.users = [
    { id: "agent", email: "agent@example.com", role: "AGENT", isActive: true, oidcSub: "sub-agent" },
    { id: "admin", email: "admin@example.com", role: "ADMIN", isActive: true, oidcSub: "sub-admin" },
    { id: "gone", email: "gone@example.com", role: "AGENT", isActive: false, oidcSub: "sub-gone" },
    { id: "unlinked", email: "unlinked@example.com", role: "USER", isActive: true },
    { id: world.patUser, email: "pat@example.com", role: "AGENT", isActive: true },
  ];
  published = [signing.jwk];
  resetOidcApiKeys();
  fetchMock.mockReset();
  serveIssuer();
  vi.stubGlobal("fetch", fetchMock);
  vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.restoreAllMocks();
  for (const name of ["AUTH_OIDC_ISSUER", "AUTH_OIDC_ID", "AUTH_OIDC_API_AUDIENCE", "AUTH_OIDC_API_ISSUER"]) delete process.env[name];
});

describe("config and token shape", () => {
  it("is off without an audience and reuses the sign-in issuer by default", () => {
    expect(oidcApiConfig({ AUTH_OIDC_ISSUER: ISSUER })).toBeNull();
    expect(oidcApiConfig({ AUTH_OIDC_ISSUER: ISSUER, AUTH_OIDC_API_AUDIENCE: AUDIENCE })).toMatchObject({
      issuer: ISSUER, audience: AUDIENCE, subMatchesLogin: true,
    });
    expect(oidcApiConfig({ AUTH_OIDC_ISSUER: ISSUER, AUTH_OIDC_API_AUDIENCE: AUDIENCE, AUTH_OIDC_API_ISSUER: "https://other.example.com" }))
      .toMatchObject({ issuer: "https://other.example.com", subMatchesLogin: false });
  });

  it("refuses an audience without any issuer", () => {
    expect(() => oidcApiConfig({ AUTH_OIDC_API_AUDIENCE: AUDIENCE })).toThrow(/issuer/i);
  });

  it("tells a JWT from a PAT", async () => {
    expect(looksLikeJwt(await token())).toBe(true);
    expect(looksLikeJwt(PAT)).toBe(false);
    expect(looksLikeJwt("servio_pat_a.b.c")).toBe(false);
  });
});

describe("a valid OIDC access token", () => {
  it("acts as the account linked to its sub, with the role's scopes", async () => {
    const result = await authenticate(await token());
    expect(result.principal).toEqual({
      tokenId: null, userId: "agent", role: "AGENT", scopes: ["read", "write"], authMethod: "oidc_token",
    });
  });

  it("grants no ADMIN-only scope to a non-admin, and admin to an ADMIN", async () => {
    const agent = await guard(request(await token()), "import:write");
    expect("response" in agent && agent.response.status).toBe(403);
    const admin = await guard(request(await token({ sub: "sub-admin", email: "admin@example.com" })), "import:write");
    expect("principal" in admin && admin.principal.userId).toBe("admin");
  });

  it("accepts an RFC 9068 at+jwt token without a typ claim", async () => {
    const result = await authenticate(await token({ typ: undefined }, { typ: "at+jwt" }));
    expect(result.principal?.userId).toBe("agent");
  });

  it("refetches the keys when a token names an unknown kid", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    expect((await authenticate(await token())).status).toBe(200);
    published = [signing.jwk, rotated.jwk];
    vi.setSystemTime(Date.now() + 31_000);
    const result = await authenticate(await token({}, { key: rotated, alg: "ES256" }));
    expect(result.principal?.userId).toBe("agent");
  });
});

describe("refused tokens", () => {
  const cases: [string, () => Promise<string>][] = [
    ["a wrong audience", () => token({ aud: "someone-else" })],
    ["a wrong issuer", () => token({ iss: "https://evil.example.com/realms/example" })],
    ["a bad signature", () => token({}, { key: stranger })],
    ["an iat in the future", () => token({ iat: now() + 3600 })],
    ["an ID token", () => token({ typ: "ID" })],
    ["a refresh token", () => token({ typ: "Refresh" })],
    ["a token only for the sign-in client without an access-token marker", async () => {
      process.env.AUTH_OIDC_API_AUDIENCE = LOGIN_CLIENT;
      return token({ aud: LOGIN_CLIENT, typ: undefined });
    }],
    ["alg none", async () => `${b64url({ alg: "none", kid: "key-1" })}.${b64url({ iss: ISSUER, aud: AUDIENCE, sub: "sub-agent", exp: now() + 300, typ: "Bearer" })}.`],
    ["HS256", async () =>
      new SignJWT({ typ: "Bearer" }).setProtectedHeader({ alg: "HS256", kid: "key-1" }).setIssuer(ISSUER).setAudience(AUDIENCE)
        .setSubject("sub-agent").setExpirationTime(now() + 300).sign(new TextEncoder().encode("0123456789abcdef0123456789abcdef"))],
  ];

  it.each(cases)("refuses %s with 401 invalid_token", async (_name, make) => {
    const result = await authenticate(await make());
    expect(result.status).toBe(401);
    expect(result.wwwAuthenticate).toBe('Bearer error="invalid_token"');
    expect(result.message).toBe("The access token is not valid for this API.");
  });

  it("refuses an expired token and says so", async () => {
    const result = await authenticate(await token({ exp: now() - 120, iat: now() - 600 }));
    expect(result).toMatchObject({ status: 401, message: "The access token has expired." });
  });

  it("refuses all tokens when discovery names another issuer", async () => {
    serveIssuer("https://evil.example.com");
    expect((await authenticate(await token())).status).toBe(401);
  });
});

describe("account mapping", () => {
  const noAccount = "The access token belongs to no active Servio account.";

  it("falls back to a verified email of an account without an SSO identity", async () => {
    const result = await authenticate(await token({ sub: "sub-new", email: "unlinked@example.com" }));
    expect(result.principal).toMatchObject({ userId: "unlinked", role: "USER", scopes: ["read", "write"] });
  });

  it("refuses an unlinked sub whose email is not verified", async () => {
    const result = await authenticate(await token({ sub: "sub-new", email: "unlinked@example.com", email_verified: false }));
    expect(result).toMatchObject({ status: 401, message: noAccount });
  });

  it("refuses an email match on an account linked to another identity", async () => {
    const result = await authenticate(await token({ sub: "sub-other", email: "agent@example.com" }));
    expect(result).toMatchObject({ status: 401, message: noAccount });
  });

  it("refuses an unknown user", async () => {
    const result = await authenticate(await token({ sub: "sub-new", email: "nobody@example.com" }));
    expect(result).toMatchObject({ status: 401, wwwAuthenticate: 'Bearer error="invalid_token"', message: noAccount });
  });

  it("refuses a deactivated user", async () => {
    const result = await authenticate(await token({ sub: "sub-gone", email: "gone@example.com" }));
    expect(result).toMatchObject({ status: 401, message: noAccount });
  });

  it("ignores the sign-in links when the API trusts another issuer", async () => {
    process.env.AUTH_OIDC_API_ISSUER = ISSUER;
    process.env.AUTH_OIDC_ISSUER = "https://login.example.com/realms/example";
    const linkedOnly = await authenticate(await token({ email: "nobody@example.com" }));
    expect(linkedOnly.status).toBe(401);
    const byEmail = await authenticate(await token({ sub: "sub-x", email: "agent@example.com" }));
    expect(byEmail.principal?.userId).toBe("agent");
  });
});

describe("personal access tokens", () => {
  it("keep working while OIDC tokens are on", async () => {
    const result = await authenticate(PAT);
    expect(result.principal).toEqual({ tokenId: "tok", userId: world.patUser, role: "AGENT", scopes: ["tickets:read"], authMethod: "pat" });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("are the only Bearer type while the feature is off: a JWT is refused like an unknown PAT", async () => {
    delete process.env.AUTH_OIDC_API_AUDIENCE;
    const jwt = await authenticate(await token());
    expect(jwt).toMatchObject({ status: 401, wwwAuthenticate: null, message: "Missing or invalid API token. Send 'Authorization: Bearer <token>'." });
    expect(fetchMock).not.toHaveBeenCalled();
    expect((await authenticate(PAT)).principal?.userId).toBe(world.patUser);
  });

  it("refuse an unknown PAT exactly as before", async () => {
    const result = await authenticate("servio_pat_unknown_0123456789abcdef");
    expect(result).toMatchObject({ status: 401, wwwAuthenticate: null, message: "Missing or invalid API token. Send 'Authorization: Bearer <token>'." });
  });
});
