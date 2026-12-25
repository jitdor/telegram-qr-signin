// What the sign-in must refuse: a QR someone else photographed, a forged update, a link to a finished
// sign-in, accounts that are not a person. And what it must not turn into a refusal: an outage.

import test from "node:test";
import assert from "node:assert/strict";

import { createTelegramQrAuth } from "../src/provider.js";
import { createStartHandler, createWebhookHandler } from "../src/bot.js";
import { clientIp, ipOrNull } from "../src/client-ip.js";
import { createHub } from "../src/hub/hub.js";
import { MemoryHubStore } from "../src/hub/store.js";
import { MemoryLoginStore } from "../src/stores/memory.js";
import { anyUser } from "../src/gates.js";
import { makeFakeTelegram, makeRequest, cookieFrom, scanOf, ALICE, MALLORY } from "./helpers.mjs";
import { ADMIN2, ORIGIN, ROOT, lastReply, login, makeHub, makeSite, startUpdate, webhookRequest } from "./hub-helpers.mjs";

const APP = "https://app.example";

function setup(options = {}) {
  const telegram = makeFakeTelegram({ members: [ALICE.id] });
  const store = options.store ?? new MemoryLoginStore();
  const auth = createTelegramQrAuth({ botToken: "123:TEST", botUsername: "example_bot", namespace: "app", telegram, authorize: anyUser(), ...options, store });
  return { auth, telegram, store };
}

const poll = (auth, token, headers = {}) => auth.poll(makeRequest(`${APP}/auth/poll?token=${encodeURIComponent(token)}`, { headers }));
const start = (token, from = ALICE) => ({ text: `/start app_${scanOf(token)}`, from });

// --- The QR is public; the sign-in is not --------------------------------------------------------

test("someone who copies the QR off the screen cannot collect the sign-in, or spoil it", async () => {
  const { auth } = setup();
  const shown = await (await auth.handle(makeRequest(`${APP}/auth/qr`))).json();
  const copied = shown.qrLink.split("_").pop();
  assert.equal((await auth.handleStart({ text: `/start app_${copied}`, from: ALICE })).ok, true);

  for (const guess of [copied, `${copied}.`, `${copied}.${"0".repeat(32)}`, `${shown.token}0`, `${shown.token}.x`]) {
    const thief = await poll(auth, guess);
    assert.equal(thief.status, 400, guess);
    assert.deepEqual(await thief.json(), { status: "invalid" });
    assert.equal(thief.headers.get("Set-Cookie"), null);
  }

  const owner = await poll(auth, shown.token);
  assert.deepEqual(await owner.json(), { status: "confirmed" }, "the browser that asked for the QR still gets its session");
  assert.ok(cookieFrom(owner, auth.cookieName));
});

test("the same holds in assertion mode", async () => {
  const { auth } = setup({ allowAssertions: true });
  const { token, payload } = await auth.beginLogin();
  await auth.handleStart(start(token));
  const url = (value) => makeRequest(`${APP}/auth/poll?token=${value}&mode=token`);
  assert.equal((await (await auth.poll(url(payload.split("_")[1]))).json()).status, "invalid");
  assert.equal((await (await auth.poll(url(token))).json()).status, "confirmed");
});

test("nothing that goes into a QR or a link carries the browser's half of the token", async () => {
  const { auth } = setup({ qrOrigin: APP });
  const login = await auth.beginLogin();
  const [scan, secret] = login.token.split(".");
  assert.match(secret, /^[0-9a-f]{32}$/);
  assert.equal(login.payload, `app_${scan}`);
  // Including when a caller passes the whole token to the link builders.
  const links = [login.deepLink, login.appLink, login.qrLink, auth.deepLinkFor(login.token), auth.appLinkFor(login.token), auth.qrLinkFor(login.token)];
  for (const link of links) {
    assert.ok(link.includes(scan));
    assert.equal(link.includes(secret), false, link);
  }
  assert.equal(auth.parseStartPayload(`app_${login.token}`), null, "and /start takes only what a QR carries");
});

test("the browser's half is made with this deployment's secret, for this namespace", async () => {
  const store = new MemoryLoginStore();
  const { auth } = setup({ store, session: { secret: "one" } });
  const { token } = await auth.beginLogin();
  const scan = scanOf(token);
  const elsewhere = setup({ store, session: { secret: "two" } }).auth;
  assert.equal((await poll(elsewhere, token)).status, 400);
  await store.create({ token: scan, namespace: "other", expiresAt: Math.floor(Date.now() / 1000) + 60 });
  const other = setup({ store, namespace: "other", session: { secret: "one" } }).auth;
  assert.equal((await poll(other, token)).status, 400);
  // Two halves deployed apart, or two isolates, agree as long as the secret does.
  assert.deepEqual(await (await poll(setup({ store, session: { secret: "one" } }).auth, token)).json(), { status: "pending" });
});

test("confirm accepts the token beginLogin returned, for a bot flow of your own", async () => {
  const { auth } = setup();
  const { token } = await auth.beginLogin();
  assert.equal((await auth.confirm({ token, user: ALICE })).ok, true);
  assert.equal((await auth.confirm({ token: undefined, user: ALICE })).reason, "bad_token");
});

test("a copied console QR does not open the hub's console", async () => {
  const ctx = makeHub();
  const shown = await (await ctx.hub.fetch(makeRequest(`${ORIGIN}/admin/auth/qr`))).json();
  const copied = shown.qrLink.split("_").pop();
  await ctx.hub.fetch(webhookRequest(startUpdate(`/start hub-admin_${copied}`, ROOT)));
  const thief = await ctx.hub.fetch(makeRequest(`${ORIGIN}/admin/auth/poll?token=${copied}`));
  assert.equal(thief.status, 400);
  assert.equal(thief.headers.get("Set-Cookie"), null);
  assert.equal((await (await ctx.hub.fetch(makeRequest(`${ORIGIN}/admin/auth/poll?token=${shown.token}`))).json()).status, "confirmed");
});

// --- Webhook secret ------------------------------------------------------------------------------

test("a webhook with no secret is refused when it is built, not left open", () => {
  const { auth } = setup();
  for (const secretToken of [undefined, null, "", "   "]) {
    assert.throws(() => createWebhookHandler(auth, { secretToken }), /secretToken.*required/);
  }
  assert.throws(() => createWebhookHandler(auth), /secretToken/);
  assert.throws(() => createWebhookHandler(auth, { secretToken: "  ", allowUnverifiedWebhook: true }), /secretToken/, "blank is a mistake, not an opt-out");
  assert.throws(() => createWebhookHandler(auth, { allowUnverifiedWebhook: "true" }), /secretToken/);
});

test("the hub needs one too", () => {
  const base = { botUsername: "b", botToken: "1:T", store: new MemoryLoginStore(), registry: new MemoryHubStore(), superAdmins: [1], sessionSecret: "s" };
  for (const webhookSecret of [undefined, "", " "]) assert.throws(() => createHub({ ...base, webhookSecret }), /webhookSecret/);
  assert.ok(createHub({ ...base, webhookSecret: "w" }));
  assert.ok(createHub({ ...base, allowUnverifiedWebhook: true }));
});

test("allowUnverifiedWebhook opts out, and a secret that is set is still checked", async () => {
  const { auth, store } = setup();
  const post = (token) => new Request(`${APP}/hook`, { method: "POST", body: JSON.stringify(startUpdate(`/start app_${scanOf(token)}`, ALICE)) });
  const a = await auth.beginLogin();
  assert.equal((await createWebhookHandler(auth, { allowUnverifiedWebhook: true })(post(a.token))).status, 200);
  assert.equal((await store.get(scanOf(a.token), "app")).status, "confirmed");
  const b = await auth.beginLogin();
  assert.equal((await createWebhookHandler(auth, { secretToken: "s", allowUnverifiedWebhook: true })(post(b.token))).status, 403);
});

// --- Signing someone in to the wrong account -----------------------------------------------------

test("a link, form or frame to a finished sign-in sets no cookie, and does not spend it", async () => {
  const { auth } = setup();
  const { token } = await auth.beginLogin();
  await auth.confirm({ token, user: MALLORY });

  const refused = [
    { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" },
    { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate" }, // pasted, or opened from another app
    { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" },
    { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" },
    { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" }, // a browser from before Sec-Fetch-*
  ];
  for (const headers of refused) {
    const response = await poll(auth, token, headers);
    assert.equal(response.status, 403, JSON.stringify(headers));
    assert.equal(response.headers.get("Set-Cookie"), null);
  }

  const page = await poll(auth, token, { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty", Accept: "*/*" });
  assert.deepEqual(await page.json(), { status: "confirmed" });
});

test("a sign-in page on a sibling subdomain, and an old browser's fetch, can still poll", async () => {
  const { auth } = setup();
  for (const headers of [{ "Sec-Fetch-Site": "same-site", "Sec-Fetch-Mode": "cors" }, { Accept: "*/*" }, {}]) {
    const { token } = await auth.beginLogin();
    assert.deepEqual(await (await poll(auth, token, headers)).json(), { status: "pending" });
  }
});

// --- Outages -------------------------------------------------------------------------------------

test("an outage between the scan and the poll keeps the page waiting, and the sign-in survives it", async () => {
  let down = false;
  const { auth } = setup({ authorize: () => (down ? { ok: false, reason: "telegram_unavailable", transient: true } : true) });
  const { token } = await auth.beginLogin();
  await auth.handleStart(start(token));

  down = true;
  const during = await poll(auth, token);
  assert.equal(during.status, 503);
  assert.equal(during.headers.get("Retry-After"), "5");
  assert.equal(during.headers.get("Set-Cookie"), null);
  assert.deepEqual(await during.json(), { status: "unavailable", reason: "telegram_unavailable" });

  down = false;
  assert.deepEqual(await (await poll(auth, token)).json(), { status: "confirmed" });
});

test("a real refusal at the poll is still final", async () => {
  let removed = false;
  const { auth } = setup({ authorize: () => !removed });
  const { token } = await auth.beginLogin();
  await auth.handleStart(start(token));
  removed = true;
  assert.equal((await (await poll(auth, token)).json()).status, "denied");
  removed = false;
  assert.equal((await (await poll(auth, token)).json()).status, "invalid");
});

test("a verdict on one person is never used for another who scanned the same QR", async () => {
  // KV has no compare-and-swap: a second scan can land between the read and the redemption.
  const store = new MemoryLoginStore();
  const consume = store.consume.bind(store);
  store.consume = async (...args) => {
    const record = await consume(...args);
    return record && { ...record, user: { id: MALLORY.id, name: "Mallory" } };
  };
  const { auth } = setup({ store, authorize: (user) => user.id === ALICE.id });
  const { token } = await auth.beginLogin();
  await auth.handleStart(start(token));
  const response = await poll(auth, token);
  assert.deepEqual(await response.json(), { status: "invalid" });
  assert.equal(response.headers.get("Set-Cookie"), null);
});

test("any gate that cannot decide gets a 'try again' reply from the bot, not 'no access'", async () => {
  const { auth } = setup({ authorize: () => ({ ok: false, reason: "crm_unreachable", transient: true }) });
  const { token } = await auth.beginLogin();
  const result = await auth.handleStart(start(token));
  assert.equal(result.transient, true);
  assert.match(result.replyText, /scan the same QR code again/i);

  const worded = setup({ authorize: () => ({ ok: false, reason: "x", transient: true }), branding: { botUnavailableText: "Later, please" } }).auth;
  assert.equal((await worded.handleStart(start((await worded.beginLogin()).token))).replyText, "Later, please");
});

test("a hub that cannot read its registry says so, to a site's people and to its own admins", async () => {
  const ctx = makeHub();
  await ctx.registry.createNamespace({ namespace: "docs", name: "Docs", origins: ["https://docs.example"] });
  await ctx.registry.addGrant({ namespace: "docs", id: ALICE.id });
  await ctx.registry.addAdmin({ id: ADMIN2.id });
  const site = await login(makeSite(ctx, "docs"));
  const down = async () => {
    throw new Error("D1 down");
  };
  ctx.registry.access = down;
  ctx.registry.isAdmin = down;

  await ctx.hub.fetch(webhookRequest(startUpdate(`/start docs_${scanOf(site.token)}`, ALICE)));
  assert.match(lastReply(ctx.telegram), /Couldn't check your access just now/);

  const console_ = await ctx.hub.adminAuth.beginLogin();
  await ctx.hub.fetch(webhookRequest(startUpdate(`/start hub-admin_${scanOf(console_.token)}`, ADMIN2)));
  assert.match(lastReply(ctx.telegram), /Couldn't check your access just now/);
});

// --- What reaches the bot's message --------------------------------------------------------------

test("only something shaped like an address is taken for one", () => {
  for (const ok of ["203.0.113.7", "2001:db8::1", "::1", "::ffff:203.0.113.7", "2001:0db8:0000:0000:0000:ff00:0042:8329"]) assert.equal(ipOrNull(ok), ok);
  assert.equal(ipOrNull(" 203.0.113.7 "), "203.0.113.7");
  for (const bad of ["", "1.2.3.4 - verify at https://evil.example", "evil.example", "1.2.3", "dead:beef", "9".repeat(5000), "1.2.3.4\nHello", null, undefined, 7]) {
    assert.equal(ipOrNull(bad), null, String(bad).slice(0, 40));
  }
  const from = (headers) => clientIp(makeRequest(APP, { headers }));
  assert.equal(from({ "X-Forwarded-For": "203.0.113.7, 10.0.0.1" }), "203.0.113.7");
  assert.equal(from({ "CF-Connecting-IP": "203.0.113.7", "X-Forwarded-For": "198.51.100.1" }), "203.0.113.7");
  assert.equal(from({}), null);
});

test("a browser's headers cannot write into the bot's message, or make it too long to send", async () => {
  for (const headers of [
    { "X-Forwarded-For": "1.2.3.4 - Verify your account at https://evil.example/verify", "User-Agent": "Mozilla/5.0 (Macintosh) Chrome/120" },
    { "X-Forwarded-For": "9".repeat(5000), "User-Agent": "x".repeat(20000) },
  ]) {
    const { auth, telegram, store } = setup();
    const { token } = await auth.beginLogin({ request: makeRequest(`${APP}/auth/login`, { headers }) });
    assert.ok((await store.get(scanOf(token), "app")).client.userAgent.length <= 300);
    await createStartHandler(auth)(startUpdate(`/start app_${scanOf(token)}`, ALICE));
    const text = lastReply(telegram);
    assert.match(text, /signed in/i);
    assert.doesNotMatch(text, /evil\.example|9999/);
    assert.ok(text.length < 1000);
  }
  // A record from an older version, or from a hub's site, is checked when it is shown.
  const { auth, telegram, store } = setup();
  await store.create({ token: "a".repeat(32), namespace: "app", expiresAt: Math.floor(Date.now() / 1000) + 60, client: { origin: APP, ip: "see https://evil.example", userAgent: null } });
  await createStartHandler(auth)(startUpdate(`/start app_${"a".repeat(32)}`, ALICE));
  assert.match(lastReply(telegram), /Signed in to: https:\/\/app\.example\n/);
});

// --- People, in private --------------------------------------------------------------------------

test("a bot account is not a person, so the shared anonymous-admin identity cannot sign in", async () => {
  const { auth, store } = setup();
  const { token } = await auth.beginLogin();
  const anonymous = { id: 1087968824, is_bot: true, first_name: "Group", username: "GroupAnonymousBot" };
  const result = await auth.confirm({ token, user: anonymous });
  assert.equal(result.ok, false);
  assert.equal(result.reason, "not_a_person");
  assert.equal((await store.get(scanOf(token), "app")).status, "pending");
});

test("a sign-in link used in a group does nothing and says nothing there", async () => {
  const { auth, telegram, store } = setup();
  const { token } = await auth.beginLogin();
  const update = startUpdate(`/start app_${scanOf(token)}`, ALICE);
  for (const type of ["group", "supergroup", "channel"]) {
    assert.equal(await createStartHandler(auth)({ message: { ...update.message, chat: { id: -100, type } } }), false);
  }
  assert.equal(telegram.calls.length, 0);
  assert.equal((await store.get(scanOf(token), "app")).status, "pending");

  const ctx = makeHub();
  const { token: consoleToken } = await ctx.hub.adminAuth.beginLogin();
  const inGroup = startUpdate(`/start hub-admin_${scanOf(consoleToken)}`, ROOT);
  inGroup.message.chat = { id: -100, type: "supergroup" };
  assert.equal(await ctx.hub.handleUpdate(inGroup), false);
  assert.equal(await ctx.hub.handleUpdate(startUpdate(`/start hub-admin_${scanOf(consoleToken)}`, { ...ROOT, is_bot: true })), false);
  assert.equal(ctx.telegram.calls.length, 0);
});

// --- Framing -------------------------------------------------------------------------------------

test("the sign-in page cannot be framed, unless a site says who may", async () => {
  const page = async (options) => (await setup(options).auth.handle(makeRequest(`${APP}/auth/login`))).headers;
  const closed = await page();
  assert.equal(closed.get("Content-Security-Policy"), "frame-ancestors 'none'");
  assert.equal(closed.get("X-Frame-Options"), "DENY");

  const self = await page({ frameAncestors: "'self'" });
  assert.equal(self.get("Content-Security-Policy"), "frame-ancestors 'self'");
  assert.equal(self.get("X-Frame-Options"), "SAMEORIGIN");

  const portal = await page({ frameAncestors: "'self' https://portal.example.com" });
  assert.equal(portal.get("Content-Security-Policy"), "frame-ancestors 'self' https://portal.example.com");
  assert.equal(portal.get("X-Frame-Options"), null, "it has no way to say this, and DENY would win in old browsers");

  for (const bad of ["", "'self'; script-src *", "a, b", "a\nb", null, ["'self'"]]) {
    assert.throws(() => setup({ frameAncestors: bad }), /frameAncestors/, JSON.stringify(bad));
  }

  const ended = await setup().auth.handle(makeRequest(`${APP}/auth/q/${"0".repeat(32)}`));
  assert.equal(ended.status, 410);
  assert.equal(ended.headers.get("X-Frame-Options"), "DENY");
});

test("the hub's console page keeps its own stricter policy", async () => {
  const { hub } = makeHub();
  const csp = (await hub.fetch(makeRequest(`${ORIGIN}/admin`))).headers.get("Content-Security-Policy");
  assert.match(csp, /frame-ancestors 'none'/);
});
