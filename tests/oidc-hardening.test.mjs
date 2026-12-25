// The token endpoint under misuse: a code used twice, a copied database, a refresh that never ends,
// a scope nobody granted, someone guessing a client's secret. On every store.

import test from "node:test";
import assert from "node:assert/strict";

import { createTelegramQrAuth } from "../src/provider.js";
import { MemoryLoginStore } from "../src/stores/memory.js";
import { anyUser } from "../src/gates.js";
import { createOidcProvider } from "../src/oidc/provider.js";
import { generateSigningKey, loadSigningKeys } from "../src/oidc/keys.js";
import { StaticClientRegistry, validateClient } from "../src/oidc/clients.js";
import { MemoryOidcStore, KvOidcStore } from "../src/oidc/store.js";
import { D1OidcStore } from "../src/oidc/d1-store.js";
import { createPkcePair } from "../src/oidc/pkce.js";
import { makeFakeD1, makeFakeKV, makeFakeTelegram, makeRequest, cookieFrom, ALICE } from "./helpers.mjs";

const ISSUER = "https://auth.example.com";
const REDIRECT = "https://app.example.com/callback";
const DAY = 24 * 3600;
const signingKeys = await loadSigningKeys(await generateSigningKey());

const CLIENTS = [
  { client_id: "app", client_name: "App", redirect_uris: [REDIRECT], scopes: ["openid", "profile", "offline_access"], first_party: true },
  { client_id: "third", client_name: "Third", redirect_uris: [REDIRECT], scopes: ["openid", "profile"] },
  { client_id: "server", client_name: "Server", type: "confidential", client_secret: "correct horse", redirect_uris: [REDIRECT], first_party: true },
];

async function setup(overrides = {}) {
  const auth = createTelegramQrAuth({
    botToken: "123:TEST",
    botUsername: "example_bot",
    store: new MemoryLoginStore(),
    namespace: "idp",
    telegram: makeFakeTelegram(),
    authorize: anyUser(),
  });
  const events = [];
  const store = overrides.store ?? new MemoryOidcStore();
  const oidc = createOidcProvider({ auth, issuer: ISSUER, keys: signingKeys, clients: new StaticClientRegistry(CLIENTS), onEvent: (e) => events.push(e), ...overrides, store });
  const { token } = await auth.beginLogin();
  await auth.confirm({ token, user: ALICE });
  const polled = await auth.poll(makeRequest(`${ISSUER}/auth/poll?token=${token}`));
  const cookie = `${auth.cookieName}=${cookieFrom(polled, auth.cookieName)}`;
  return { oidc, auth, store, events, cookie };
}

async function authorize({ oidc, cookie }, extra = {}) {
  const pkce = await createPkcePair();
  const params = { client_id: "app", redirect_uri: REDIRECT, response_type: "code", scope: "openid profile offline_access", code_challenge: pkce.challenge, code_challenge_method: "S256", ...extra };
  const response = await oidc.handle(makeRequest(`${ISSUER}/authorize?${new URLSearchParams(params)}`, { cookie }));
  return { response, pkce };
}

async function redemption(ctx) {
  const { response, pkce } = await authorize(ctx);
  const code = new URL(response.headers.get("Location")).searchParams.get("code");
  return { grant_type: "authorization_code", code, redirect_uri: REDIRECT, client_id: "app", code_verifier: pkce.verifier };
}

const post = (oidc, path, body, { headers = {}, cf } = {}) => {
  const request = new Request(`${ISSUER}${path}`, { method: "POST", headers, body: new URLSearchParams(body) });
  if (cf) Object.defineProperty(request, "cf", { value: cf });
  return oidc.handle(request);
};
const refresh = (oidc, refresh_token, extra = {}) => post(oidc, "/token", { grant_type: "refresh_token", refresh_token, client_id: "app", ...extra });

const STORES = {
  MemoryOidcStore: () => new MemoryOidcStore(),
  KvOidcStore: () => new KvOidcStore(makeFakeKV()),
  D1OidcStore: () => new D1OidcStore(makeFakeD1({ sql: "oidc-d1.sql" })),
};

for (const [name, makeStore] of Object.entries(STORES)) {
  test(`${name}: a code used twice ends what the first use started`, async () => {
    const ctx = await setup({ store: makeStore() });
    const body = await redemption(ctx);
    const tokens = await (await post(ctx.oidc, "/token", body)).json();
    assert.ok(tokens.refresh_token);

    const replay = await post(ctx.oidc, "/token", body);
    assert.equal(replay.status, 400);
    assert.equal((await replay.json()).error, "invalid_grant");
    assert.ok(ctx.events.some((e) => e.type === "token.code_reuse" && e.client_id === "app"));
    assert.equal((await refresh(ctx.oidc, tokens.refresh_token)).status, 400, "whoever redeemed it first is cut off");
  });

  test(`${name}: what is stored cannot be presented as a refresh token`, async () => {
    const saved = [];
    const store = makeStore();
    const save = store.saveRefreshToken.bind(store);
    store.saveRefreshToken = (key, ...rest) => (saved.push(key), save(key, ...rest));
    const ctx = await setup({ store });
    const tokens = await (await post(ctx.oidc, "/token", await redemption(ctx))).json();

    assert.match(saved[0], /^sha256:[0-9a-f]{64}$/);
    assert.notEqual(saved[0], `sha256:${tokens.refresh_token}`);
    for (const stolen of [saved[0], saved[0].slice("sha256:".length)]) {
      assert.equal((await refresh(ctx.oidc, stolen)).status, 400);
    }
    const next = await refresh(ctx.oidc, tokens.refresh_token);
    assert.equal(next.status, 200, "and the attempts cost the real client nothing");

    await post(ctx.oidc, "/revoke", { token: (await next.json()).refresh_token, client_id: "app" });
    assert.ok(ctx.events.some((e) => e.type === "token.revoked"));
  });
}

test("a refresh token issued before they were hashed still works once, and its replacement is hashed", async () => {
  const ctx = await setup();
  const old = "ab".repeat(32);
  await ctx.store.saveRefreshToken(old, { clientId: "app", userId: ALICE.id, profile: { name: "Alice" }, scopes: ["openid", "offline_access"], familyId: "f1", authTime: null, used: false }, 30 * DAY);

  const next = await (await refresh(ctx.oidc, old)).json();
  assert.ok(next.refresh_token);
  assert.equal(await ctx.store.getRefreshToken(next.refresh_token), null);
  assert.equal((await refresh(ctx.oidc, next.refresh_token)).status, 200);

  assert.equal((await refresh(ctx.oidc, old)).status, 400);
  assert.ok(ctx.events.some((e) => e.type === "token.refresh_reuse" && e.family === "f1"), "and reuse of it is still caught");
});

test("refreshing cannot keep a sign-in alive past refreshTokenMaxAgeSeconds", async () => {
  let clock = Math.floor(Date.now() / 1000);
  const ttls = [];
  const store = new MemoryOidcStore();
  const save = store.saveRefreshToken.bind(store);
  // The store runs on the real clock, so give it a long life and look at what it was asked for.
  store.saveRefreshToken = (key, payload, ttl) => (ttls.push(ttl), save(key, payload, 1000 * DAY));
  const ctx = await setup({ store, now: () => clock });
  let { refresh_token } = await (await post(ctx.oidc, "/token", await redemption(ctx))).json();

  for (let i = 0; i < 4; i++) {
    clock += 20 * DAY;
    const response = await refresh(ctx.oidc, refresh_token);
    assert.equal(response.status, 200, `day ${(i + 1) * 20}`);
    ({ refresh_token } = await response.json());
  }
  assert.deepEqual(ttls, [30 * DAY, 30 * DAY, 30 * DAY, 30 * DAY, 10 * DAY], "the last one dies with the family");
  clock += 10 * DAY;
  assert.equal((await refresh(ctx.oidc, refresh_token)).status, 400);
});

test("refreshTokenMaxAgeSeconds can be turned off with Infinity, and rejects nonsense", async () => {
  let clock = Math.floor(Date.now() / 1000);
  const ctx = await setup({ now: () => clock, refreshTokenMaxAgeSeconds: Infinity });
  let { refresh_token } = await (await post(ctx.oidc, "/token", await redemption(ctx))).json();
  clock += 1000 * DAY;
  assert.equal((await refresh(ctx.oidc, refresh_token)).status, 200);

  for (const bad of [0, -1, NaN, "90"]) await assert.rejects(setup({ refreshTokenMaxAgeSeconds: bad }), /refreshTokenMaxAgeSeconds/);
});

test("a refresh for a scope that was not granted is invalid_scope, and does not spend the token", async () => {
  const ctx = await setup();
  const { refresh_token } = await (await post(ctx.oidc, "/token", await redemption(ctx))).json();
  for (const scope of ["admin", "openid admin"]) {
    const refused = await refresh(ctx.oidc, refresh_token, { scope });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).error, "invalid_scope");
  }

  const narrowed = await (await refresh(ctx.oidc, refresh_token, { scope: "profile" })).json();
  assert.equal(narrowed.scope, "profile");
  assert.equal(narrowed.id_token, undefined, "no openid, no identity token");
  assert.ok(narrowed.refresh_token, "narrowing one access token does not end the grant");

  const full = await (await refresh(ctx.oidc, narrowed.refresh_token)).json();
  assert.equal(full.scope, "openid profile offline_access", "nor shrink it");
  assert.ok(full.id_token);
});

test("the limiter sees a client before its secret is checked, on /token and /revoke", async () => {
  const keys = [];
  let allow = true;
  const ctx = await setup({ rateLimit: (key) => (keys.push(key), allow) });
  keys.length = 0;
  const guess = { client_id: "server", client_secret: "wrong", grant_type: "refresh_token", refresh_token: "x", token: "x" };

  assert.equal((await post(ctx.oidc, "/token", guess)).status, 401);
  assert.deepEqual(keys, ["client_auth:server"]);

  allow = false;
  for (const path of ["/token", "/revoke"]) {
    const before = ctx.events.length;
    const limited = await post(ctx.oidc, path, { ...guess, client_secret: "correct horse" });
    assert.equal(limited.status, 429, path);
    assert.equal((await limited.json()).error, "temporarily_unavailable");
    assert.equal(ctx.events.length, before, "nothing was looked up or verified");
  }

  // The caller's address joins the key only where the platform vouches for it.
  keys.length = 0;
  const headers = { "CF-Connecting-IP": "203.0.113.7" };
  await post(ctx.oidc, "/token", guess, { headers });
  await post(ctx.oidc, "/token", guess, { headers, cf: { colo: "SIN" } });
  await post(ctx.oidc, "/token", { ...guess, client_id: "z".repeat(5000) });
  assert.deepEqual(keys, ["client_auth:server", "client_auth:server:203.0.113.7", `client_auth:${"z".repeat(100)}`]);
});

test("the consent and error pages cannot be framed", async () => {
  const ctx = await setup();
  const consent = (await authorize(ctx, { client_id: "third", scope: "openid" })).response;
  assert.equal(consent.status, 200);
  const error = (await authorize(ctx, { client_id: "nobody" })).response;
  assert.equal(error.status, 400);
  for (const response of [consent, error]) {
    assert.equal(response.headers.get("X-Frame-Options"), "DENY");
    assert.equal(response.headers.get("Content-Security-Policy"), "frame-ancestors 'none'");
  }
});

test("a spent code's marker cannot be opened as a paused request", async () => {
  const ctx = await setup();
  await redemption(ctx);
  const marker = [...ctx.store.requests.keys()].find((id) => id.startsWith("code:"));
  assert.ok(marker);
  const resumed = await ctx.oidc.handle(makeRequest(`${ISSUER}/authorize?request_id=${encodeURIComponent(marker)}`, { cookie: ctx.cookie }));
  assert.equal(resumed.status, 400);
  const posted = await ctx.oidc.handle(new Request(`${ISSUER}/consent`, { method: "POST", headers: { Cookie: ctx.cookie }, body: new URLSearchParams({ request_id: marker, csrf: "", decision: "allow" }) }));
  assert.equal(posted.status, 400);
});

test("MemoryOidcStore forgets requests and codes that ran out", async () => {
  const store = new MemoryOidcStore();
  await store.saveRequest("old", {}, -1);
  await store.saveCode("old", {}, -1);
  await store.saveRequest("new", {});
  await store.saveCode("new", {});
  assert.deepEqual([[...store.requests.keys()], [...store.codes.keys()]], [["new"], ["new"]]);
});

test("redirect URIs a browser would run or open itself are refused at registration", () => {
  const withUri = (uri) => () => validateClient({ client_id: "x", client_name: "X", redirect_uris: [uri] });
  for (const uri of ["javascript:alert(1)", "JavaScript:alert(1)", "data:text/html,hi", "vbscript:x", "file:///etc/passwd", "blob:https://a.example/1", "about:blank", "view-source:https://a.example"]) {
    assert.throws(withUri(uri), /redirect_uri/, uri);
  }
  for (const uri of ["com.example.app:/callback", "myapp://signed-in", "http://127.0.0.1/cb", REDIRECT]) assert.doesNotThrow(withUri(uri), uri);
});
