// The provider — everything the two halves of the flow need, behind one object.
//
// The flow, end to end:
//
//   1. A signed-out browser hits the app. `guard()` finds no valid cookie and returns the sign-in
//      page, which embeds a freshly minted one-time token as a QR encoding
//      https://t.me/<bot>?start=<namespace>_<token> — or, with `qrOrigin` set, an address on that
//      domain which redirects there (see `scan()` for why you might want that).
//   2. The user scans it with their phone camera or the Telegram app they are already signed into.
//      Telegram opens a chat with the bot and sends "/start <namespace>_<token>". That is the
//      entire user input budget: one scan. No phone number, no login code, no password, no typing.
//   3. The bot Worker calls `confirm()`, which runs the authorization gate against the scanner's
//      Telegram identity and, if it passes, flips the token to confirmed in the shared store.
//   4. The browser has been polling `/auth/poll` the whole time. The first poll after confirmation
//      re-runs the gate, consumes the token, and sets a signed HttpOnly session cookie.
//   5. Every later request re-runs the gate against the cookie's user id, so access revoked in
//      Telegram is revoked here on the next request rather than at cookie expiry.
//
// Why not Telegram's own Login Widget: it authenticates by phone number entry and SMS/app code —
// there is no QR path through it. Deep-link `/start` payloads are the only mechanism Telegram
// offers where a scan alone carries a server-chosen nonce back to you.

import { hmacSha256, randomToken, timingSafeEqualHex, toHex, tokenPattern } from "./crypto.js";
import { clientIp } from "./client-ip.js";
import { qrSvg as renderQrSvg } from "./qr.js";
import { createSessionCodec, DEFAULT_MAX_AGE_SECONDS } from "./session.js";
import { TelegramClient, displayName, toAuthUser } from "./telegram.js";
import { anyUser, normalize as normalizeGate } from "./gates.js";
import { renderLoginPage as defaultRenderLoginPage, renderScanEndedPage } from "./login-page.js";
import { fontResponse } from "./fonts/index.js";
import { previewFileName, previewResponse } from "./preview/index.js";

/**
 * The status values `/auth/poll` can return. A custom login page must understand all
 * six; "unavailable" (503) means the gate could not decide just now, so keep polling as for "pending".
 */
export const POLL_STATUSES = ["pending", "confirmed", "expired", "invalid", "denied", "unavailable"];

/**
 * Header set on every sign-in page response. `Cache-Control: no-store` keeps browsers and proxies
 * from caching the page, but a service worker's Cache API ignores it, so an offline service worker
 * should check for this header and never store the response.
 */
export const LOGIN_PAGE_HEADER = "X-Telegram-Qr-Auth";

const DEFAULT_TOKEN_TTL_SECONDS = 600; // 10 minutes — long enough to find your phone, short enough to matter
const NAMESPACE_RE = /^[A-Za-z0-9-]{1,24}$/; // no "_": it is the payload separator
const POLL_KEY_LABEL = "TelegramQrAuthPollKey"; // domain separation from the session key, which shares its secret
const MAX_USER_AGENT_LENGTH = 300;
// One or more CSP sources. No ";" or ",", which would end the directive or the policy.
const FRAME_ANCESTORS_RE = /^[^;,\u0000-\u001f\u007f]+$/;

/**
 * @param {object} config
 * @param {string} [config.botToken]        Bot token. Required unless `telegram` is supplied.
 * @param {string} config.botUsername       Bot @username without the "@" — the QR points at it.
 * @param {object} config.store             A login store (see ./stores).
 * @param {string} [config.namespace="app"] Distinguishes this app's tokens in the deep-link
 *   payload and in the store, so one bot can front several apps. Also the default cookie name.
 * @param {Function} [config.authorize]     Authorization gate (see ./gates.js). Defaults to
 *   `anyUser()` — override it for anything real.
 * @param {object} [config.session]         Session cookie options; `session.secret` defaults to
 *   the bot token.
 * @param {object} [config.telegram]        Bring-your-own Telegram client exposing
 *   `call(method, payload)`.
 * @param {number} [config.tokenTtlSeconds=600]
 * @param {number} [config.tokenBytes=16]
 * @param {string} [config.basePath="/auth"]
 * @param {string} [config.redirectTo="/"]  Where the page sends the browser after sign-in.
 * @param {number} [config.pollIntervalMs=2000]
 * @param {object} [config.branding]        See DEFAULT_BRANDING in ./login-page.js.
 * @param {object} [config.qr]              See qrSvg options in ./qr.js.
 * @param {string} [config.qrOrigin]        Opt-in. An https origin you serve this app at, e.g.
 *   "https://app.example.com". The QR then encodes https://<qrOrigin><basePath>/q/<token>, which
 *   redirects to the t.me deep link. Unset, the QR encodes the t.me deep link itself.
 * @param {Function} [config.renderLoginPage]  Replace the built-in page entirely. It may return a
 *   string or a promise of one, and is given `origin` (where the page is being served from, when the
 *   request is known) along with the rest of what the built-in page uses.
 * @param {Function} [config.claims]        `(user) => object` of extra claims to sign into the
 *   cookie. Keep it small: it rides on every request, and it is signed, not encrypted.
 * @param {boolean} [config.captureClient=true]  Record IP/user-agent at mint time so the bot can
 *   show the user what they are signing into (see "QR phishing" in the README).
 * @param {boolean} [config.allowAssertions=false]  Let a client ask `/auth/poll?mode=token` for the
 *   signed session value in the JSON body instead of as a `Set-Cookie`. Needed by clients that
 *   have no cookie jar — a desktop app, a CLI, a PHP or C# backend on another domain. Off by
 *   default because handing the session value to page JavaScript is precisely what `HttpOnly`
 *   exists to prevent: turn it on only when non-browser clients are the ones polling.
 * @param {string} [config.frameAncestors="'none'"]  Who may show the sign-in page in a frame, as a CSP
 *   `frame-ancestors` value such as "'self'" or "https://portal.example.com". Nobody, by default.
 * @param {Function} [config.now]           Clock override, returns epoch seconds. Tests only.
 */
export function createTelegramQrAuth(config) {
  const {
    botToken,
    botUsername,
    store,
    namespace = "app",
    authorize = anyUser(),
    telegram = botToken ? new TelegramClient(botToken) : null,
    tokenTtlSeconds = DEFAULT_TOKEN_TTL_SECONDS,
    tokenBytes = 16,
    basePath = "/auth",
    redirectTo = "/",
    pollIntervalMs = 2000,
    branding,
    qr: qrOptions,
    qrOrigin: qrOriginOption,
    renderLoginPage = defaultRenderLoginPage,
    claims,
    captureClient = true,
    allowAssertions = false,
    frameAncestors = "'none'",
    now = () => Math.floor(Date.now() / 1000),
  } = config;

  if (!store) throw new Error("createTelegramQrAuth: `store` is required");
  if (!botUsername) throw new Error("createTelegramQrAuth: `botUsername` is required");
  if (!telegram && !botToken) throw new Error("createTelegramQrAuth: pass `botToken` or `telegram`");
  if (!NAMESPACE_RE.test(namespace)) {
    throw new Error("createTelegramQrAuth: `namespace` must be 1-24 chars of A-Z a-z 0-9 - (no underscore)");
  }
  const qrOrigin = qrOriginOption ? httpsOriginOf(qrOriginOption) : null;
  if (qrOriginOption && !qrOrigin) {
    throw new Error("createTelegramQrAuth: `qrOrigin` must be an https URL such as https://app.example.com");
  }

  if (typeof frameAncestors !== "string" || !FRAME_ANCESTORS_RE.test(frameAncestors)) {
    throw new Error("createTelegramQrAuth: `frameAncestors` must be a CSP source list such as \"'self'\" or \"https://portal.example.com\"");
  }

  const sessionOptions = config.session ?? {};
  const codec = createSessionCodec({
    cookieName: `${namespace}_session`,
    maxAgeSeconds: DEFAULT_MAX_AGE_SECONDS,
    ...sessionOptions,
    // The bot token is a workable default because both halves already hold it, but it means
    // rotating the bot token signs everyone out. See "Choosing a session secret" in the README.
    secret: sessionOptions.secret ?? botToken,
  });

  const TOKEN_RE = tokenPattern(tokenBytes);

  // Two tokens, because the QR is public to anyone who can see the screen. The SCAN token is what the
  // QR carries and what the bot confirms. The POLL token is what the browser collects the session
  // with: the scan token plus a MAC only this server can make, so photographing the QR (or reading the
  // chat, or the phone's history) is not enough to pick up someone else's sign-in. Derived rather than
  // stored, so no store has to know about it.
  let pollKey = null; // the bytes, not a promise: Workers will not let one request await another's

  async function pollTokenFor(scanToken) {
    pollKey ??= await hmacSha256(new TextEncoder().encode(POLL_KEY_LABEL), sessionOptions.secret ?? botToken);
    return `${scanToken}.${toHex(await hmacSha256(pollKey, `${namespace}:${scanToken}`)).slice(0, 32)}`;
  }

  /** The scan token inside a poll token; a bare scan token comes back as it is. */
  function scanTokenOf(token) {
    return String(token ?? "").split(".")[0];
  }

  /** The scan token if `presented` is a poll token this server made, else null. */
  async function verifyPollToken(presented) {
    const scanToken = scanTokenOf(presented);
    if (!TOKEN_RE.test(scanToken)) return null;
    return timingSafeEqualHex(presented, await pollTokenFor(scanToken)) ? scanToken : null;
  }

  const pollPath = joinPath(basePath, "poll");
  const loginPath = joinPath(basePath, "login");
  const logoutPath = joinPath(basePath, "logout");
  const qrPath = joinPath(basePath, "qr");
  const scanPath = joinPath(basePath, "q");
  const scanPrefix = `${scanPath}/`;
  const fontsPath = joinPath(basePath, "fonts");
  const fontsPrefix = `${fontsPath}/`;
  const previewPath = joinPath(basePath, previewFileName());

  /** `<namespace>_<scan token>` — what the QR carries and what `/start` hands back. Never the poll token. */
  function payloadFor(token) {
    return `${namespace}_${scanTokenOf(token)}`;
  }

  function deepLinkFor(token) {
    return `https://t.me/${botUsername}?start=${payloadFor(token)}`;
  }

  /** Opens the Telegram app directly, skipping the t.me web page. Cameras need an https link. */
  function appLinkFor(token) {
    return `tg://resolve?domain=${botUsername}&start=${payloadFor(token)}`;
  }

  /** What the QR encodes: https://<qrOrigin>/auth/q/<token> when `qrOrigin` is set, else the t.me deep link. */
  function qrLinkFor(token) {
    return qrOrigin ? `${qrOrigin}${scanPrefix}${scanTokenOf(token)}` : deepLinkFor(token);
  }

  /**
   * Pulls this app's token out of a `/start` payload or a whole message body. Returns null for
   * anything that isn't ours — including another app's namespace on the same bot, which is how one
   * bot can serve several apps without them stepping on each other.
   */
  function parseStartPayload(input) {
    if (typeof input !== "string") return null;
    let payload = input.trim();
    const startMatch = payload.match(/^\/start(?:@\S+)?\s+(\S+)/);
    if (startMatch) payload = startMatch[1];
    const separator = payload.indexOf("_");
    if (separator === -1) return null;
    if (payload.slice(0, separator) !== namespace) return null;
    const token = payload.slice(separator + 1);
    return TOKEN_RE.test(token) ? token : null;
  }

  /**
   * Mints a sign-in and returns everything needed to display it. `token` is what the page polls with
   * and belongs to this browser alone; what may be shown to anyone is in `payload` and the links.
   */
  async function beginLogin({ request } = {}) {
    const scanToken = randomToken(tokenBytes);
    await store.create({
      token: scanToken,
      namespace,
      expiresAt: now() + tokenTtlSeconds,
      client: captureClient && request ? describeClient(request) : null,
    });
    const qrLink = qrLinkFor(scanToken);
    return {
      token: await pollTokenFor(scanToken),
      deepLink: deepLinkFor(scanToken),
      appLink: appLinkFor(scanToken),
      qrLink,
      payload: payloadFor(scanToken),
      svg: renderQrSvg(qrLink, qrOptions),
      expiresIn: tokenTtlSeconds,
    };
  }

  /**
   * The sign-in page as an HTML string, with a fresh token already minted into it. A `redirectTo`
   * given here must be a same-site path; anything else falls back to the configured default, so
   * the page cannot be used to send people to another site.
   */
  async function loginPage({ error, request, redirectTo: to } = {}) {
    const { token, deepLink, appLink, qrLink, svg } = await beginLogin({ request });
    return renderLoginPage({
      origin: request ? safeOrigin(request.url) ?? undefined : undefined,
      token,
      deepLink,
      appLink,
      qrLink,
      qrSvg: svg,
      error,
      pollPath,
      fontsPath,
      previewPath,
      pollIntervalMs,
      branding,
      redirectTo: (to !== undefined && sameSitePath(to)) || redirectTo,
    });
  }

  /** The sign-in page as a `Response`. `clearCookie` also tears up a now-invalid session. */
  async function loginResponse({ error, status = 200, request, clearCookie = false, redirectTo: to } = {}) {
    const headers = new Headers({
      "Content-Type": "text/html; charset=UTF-8",
      // The page embeds a live one-time token, so it must never be cached by a browser, a proxy,
      // or the back button.
      "Cache-Control": "no-store, must-revalidate",
      // ...and a service worker ignores Cache-Control, so give it something to check instead.
      [LOGIN_PAGE_HEADER]: "login",
      ...framingHeaders(frameAncestors),
    });
    if (clearCookie) headers.append("Set-Cookie", codec.clearCookieHeader());
    return new Response(await loginPage({ error, request, redirectTo: to }), { status, headers });
  }

  /**
   * Bot side. Confirms a scanned token against the authorization gate.
   * Returns `{ ok, reason, user }`; reasons are "bad_token" | "not_a_person" | "unknown_or_used" | a
   * gate reason. `transient: true` on a refusal means the gate could not decide, so scanning again may work.
   */
  async function confirm({ token: presented, user: rawUser }) {
    const token = scanTokenOf(presented);
    if (!TOKEN_RE.test(token)) return { ok: false, reason: "bad_token", user: null };
    // Telegram's stand-in accounts are bots: every anonymous group admin is the same
    // GroupAnonymousBot, so signing it in would hand one identity to all of them.
    if (rawUser?.is_bot) return { ok: false, reason: "not_a_person", user: null };
    const user = toAuthUser(rawUser);

    // The gate runs *before* the token is marked confirmed, so an unauthorized scan burns nothing:
    // the token stays pending and the real user can still use the same QR.
    const gate = normalizeGate(await authorize(user, { telegram, stage: "confirm" }));
    if (!gate.ok) return { ok: false, reason: gate.reason, user, ...(gate.transient ? { transient: true } : {}) };

    const record = await store.get(token, namespace);
    const confirmed = await store.confirm(token, namespace, user);
    if (!confirmed) return { ok: false, reason: "unknown_or_used", user };
    return { ok: true, reason: null, user, client: record?.client ?? null };
  }

  /**
   * Bot side, one step up. Give it an incoming message and it tells you whether it was a sign-in
   * link for this app, what happened, and what to say back — leaving the actual sending to
   * whatever bot framework you already use. See ./bot.js to skip that last step too.
   */
  async function handleStart({ text, from }) {
    const token = parseStartPayload(text);
    if (!token) return { matched: false };
    const result = await confirm({ token, user: from });
    return { matched: true, ...result, replyText: replyTextFor(result, branding) };
  }

  /** Browser side. Polled by the sign-in page; the response that says "confirmed" carries the cookie. */
  async function poll(request) {
    const url = new URL(request.url);
    if (request.method !== "GET") return jsonResponse({ status: "invalid" }, 405);

    const wantsAssertion = url.searchParams.get("mode") === "token";
    // This response can set the session cookie, so it must only ever answer the sign-in page's own
    // fetch. Otherwise a link to a sign-in the attacker has already approved would quietly sign the
    // person who follows it in to the attacker's account. Refused before the token is touched.
    if (!wantsAssertion && !isPageFetch(request)) return jsonResponse({ status: "invalid" }, 403);

    // Reject junk, and scan tokens copied off someone's QR, before they reach the store: this
    // endpoint is unauthenticated by definition.
    const token = await verifyPollToken(url.searchParams.get("token") || "");
    if (!token) return jsonResponse({ status: "invalid" }, 400);

    const record = await store.get(token, namespace);
    if (!record) return jsonResponse({ status: "invalid" });

    if (record.status === "pending") {
      if (record.expiresAt <= now()) {
        await store.remove(token, namespace);
        return jsonResponse({ status: "expired" });
      }
      return jsonResponse({ status: "pending" });
    }

    if (wantsAssertion && !allowAssertions) {
      return jsonResponse({ status: "invalid", error: "assertion mode is not enabled on this deployment" }, 400);
    }

    if (record.status === "confirmed") {
      // Re-check authorization even though the bot already did at scan time. It costs one API call
      // and it closes the window between "scanned" and "polled". It runs before the confirmation is
      // spent, so a gate that could not decide (an outage) leaves it in place for the next poll.
      const gate =
        record.expiresAt <= now() ? null : normalizeGate(await authorize(record.user, { telegram, request, stage: "poll" }));
      if (gate && !gate.ok && gate.transient) {
        return jsonResponse({ status: "unavailable", reason: gate.reason }, 503, new Headers({ "Retry-After": "5" }));
      }

      // Single-use, whatever happens next, and taken atomically: of two polls racing for one
      // confirmation, exactly one gets the record back and the other sees nothing.
      const consumed = await consumeRecord(token);
      if (!consumed) return jsonResponse({ status: "invalid" });

      // The TTL bounds the whole sign-in, not just the scan: a confirmation nobody collected in
      // time is as dead as a QR nobody scanned.
      if (!gate || consumed.expiresAt <= now()) return jsonResponse({ status: "expired" });

      // On a store without an atomic `confirm` (KV), a second scan can overwrite the first in between.
      // The verdict above was about the first person, so it cannot be used for the second.
      if (consumed.user?.id !== record.user?.id) return jsonResponse({ status: "invalid" });

      if (!gate.ok) return jsonResponse({ status: "denied", reason: gate.reason });

      const value = await codec.sign(sessionClaims(consumed.user));

      // Non-browser clients get the signed value in the body and store it themselves; browsers get
      // it as an HttpOnly cookie they can never read.
      if (wantsAssertion) {
        return jsonResponse({ status: "confirmed", assertion: value, expiresIn: codec.maxAgeSeconds });
      }

      const headers = new Headers();
      headers.append("Set-Cookie", codec.cookieHeader(value));
      return jsonResponse({ status: "confirmed" }, 200, headers);
    }

    return jsonResponse({ status: "invalid" });
  }

  /**
   * Where the QR points when `qrOrigin` is set. The default t.me link is already https, which phone
   * cameras open; routing the scan through your own domain additionally shows the user whose site
   * they are about to sign into, and lets a dead code say so here instead of opening Telegram for
   * nothing. A live code is sent on to the t.me deep link, whose page Telegram maintains for every
   * platform, with or without the app installed.
   *
   * Read-only: opening it neither confirms nor spends the token, so link previews and scanners
   * that prefetch URLs are harmless. Only a /start from the scanner's Telegram account confirms.
   */
  async function scan(request) {
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    const url = new URL(request.url);
    const token = url.pathname.startsWith(scanPrefix) ? url.pathname.slice(scanPrefix.length) : "";
    const record = TOKEN_RE.test(token) ? await store.get(token, namespace) : null;
    if (record?.status === "pending" && record.expiresAt > now()) {
      return new Response(null, {
        status: 302,
        headers: { Location: deepLinkFor(token), "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
      });
    }
    return new Response(request.method === "HEAD" ? null : renderScanEndedPage({ branding, fontsPath }), {
      status: TOKEN_RE.test(token) ? 410 : 404,
      headers: {
        "Content-Type": "text/html; charset=UTF-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        [LOGIN_PAGE_HEADER]: "scan",
        ...framingHeaders("'none'"),
      },
    });
  }

  /**
   * The store's atomic `consume`. A bring-your-own store written before `consume` existed gets a
   * read-then-delete instead, which keeps the old behaviour, race included.
   */
  async function consumeRecord(token) {
    if (typeof store.consume === "function") return store.consume(token, namespace);
    const record = await store.get(token, namespace);
    if (!record || record.status !== "confirmed") return null;
    await store.remove(token, namespace);
    return record;
  }

  function sessionClaims(user) {
    return {
      id: user.id,
      name: displayName(user),
      username: user.username || undefined,
      ...(claims ? claims(user) : {}),
      // When this sign-in happened, stamped by us and after `claims` so a hook cannot backdate or
      // postdate it. The OIDC provider compares it against when a request was parked to tell a
      // sign-in made during that flow from a session that already existed.
      iat: now(),
    };
  }

  /** Verified cookie claims, or null. Signature and expiry only — no authorization check. */
  async function getSession(request) {
    return codec.verify(codec.read(request));
  }

  /**
   * Verifies a bearer assertion — the same signed value, arriving in an `Authorization: Bearer`
   * header instead of a cookie. This is what a service written in another language calls the
   * equivalent of; the format is deliberately simple enough to re-verify anywhere with an HMAC
   * (see "Using it from other languages" in the README).
   */
  async function verifyAssertion(assertion) {
    const bearer = typeof assertion === "string" ? assertion.replace(/^Bearer\s+/i, "") : null;
    return codec.verify(bearer);
  }

  /**
   * The guard to put in front of protected routes. Verifies the cookie *and* re-runs the
   * authorization gate live, so this is the call that makes revocation immediate.
   *
   * After sign-in the page returns to `redirectTo` if given (same-site paths only), otherwise to
   * the path that was requested, so a signed-out deep link lands where it pointed. Non-GET
   * requests fall back to the configured `redirectTo`.
   *
   * @returns {Promise<{ok: true, session: object} | {ok: false, reason: string, response: Response}>}
   */
  async function guard(request, { onDenied, redirectTo: to } = {}) {
    const returnTo = to ?? returnPathOf(request);
    const session = await getSession(request);
    if (!session) {
      return { ok: false, reason: "unauthenticated", response: await loginResponse({ request, redirectTo: returnTo }) };
    }

    const gate = normalizeGate(await authorize({ id: session.id, username: session.username }, { telegram, request, stage: "session" }));
    if (!gate.ok && gate.transient) {
      // The gate could not be evaluated (Telegram unreachable). That is not a revocation, so do not
      // clear the cookie or show "access revoked" — ask the browser to try again.
      return {
        ok: false,
        reason: gate.reason,
        response: new Response("Temporarily unable to verify your access. Please try again shortly.", {
          status: 503,
          headers: { "Retry-After": "5", "Cache-Control": "no-store", "Content-Type": "text/plain; charset=UTF-8" },
        }),
      };
    }
    if (!gate.ok) {
      const response =
        (await onDenied?.(session, gate.reason)) ??
        (await loginResponse({
          request,
          status: 403,
          clearCookie: true,
          redirectTo: returnTo,
          error: branding?.deniedText ?? "Your access to this app has been revoked.",
        }));
      return { ok: false, reason: gate.reason, response };
    }

    return { ok: true, session };
  }

  /**
   * `clearSiteData: true` also sends `Clear-Site-Data: "cache", "storage"`, which wipes the
   * origin's HTTP cache, Cache API and service worker, so no offline copy of a signed-in page
   * survives the sign-out. It clears every one of those for the whole origin, not just this app's.
   */
  function logoutResponse({ redirectTo: to = redirectTo, clearSiteData = false } = {}) {
    const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
    headers.append("Set-Cookie", codec.clearCookieHeader());
    if (clearSiteData) headers.set("Clear-Site-Data", '"cache", "storage"');
    return new Response(null, { status: 302, headers });
  }

  /**
   * Drop-in router for the auth endpoints. Returns null for paths it doesn't own, so it composes
   * with whatever routing the app already has:
   *
   *     const handled = await auth.handle(request);
   *     if (handled) return handled;
   */
  async function handle(request) {
    const url = new URL(request.url);

    if (url.pathname === pollPath) return poll(request);
    if (url.pathname === logoutPath) {
      // GET is accepted because a plain <a href="/auth/logout"> is what most apps reach for, and
      // the worst a forged logout can do is sign someone out. Prefer POST where you can.
      if (request.method !== "GET" && request.method !== "POST") return new Response("Method not allowed", { status: 405 });
      return logoutResponse();
    }
    if (url.pathname === loginPath) return loginResponse({ request });
    if (url.pathname.startsWith(scanPrefix)) return scan(request);
    if (url.pathname.startsWith(fontsPrefix)) return fontResponse(request, fontsPath);
    if (url.pathname === previewPath) return previewResponse(request, previewPath);
    if (url.pathname === qrPath) {
      // For apps that render their own sign-in UI and just want the ingredients.
      const { token, deepLink, appLink, qrLink, svg, expiresIn } = await beginLogin({ request });
      return jsonResponse({ token, deepLink, appLink, qrLink, svg, expiresIn, pollPath });
    }
    return null;
  }

  return {
    namespace,
    basePath,
    paths: { poll: pollPath, login: loginPath, logout: logoutPath, qr: qrPath, scan: scanPath, fonts: fontsPath, preview: previewPath },
    cookieName: codec.cookieName,
    tokenTtlSeconds,

    beginLogin,
    parseStartPayload,
    confirm,
    handleStart,
    poll,
    scan,
    getSession,
    verifyAssertion,
    guard,
    loginPage,
    loginResponse,
    logoutResponse,
    handle,
    deepLinkFor,
    appLinkFor,
    qrLinkFor,

    // Escape hatches for apps that need to go below the convenience layer.
    store,
    telegram,
    session: codec,
    authorize,
  };
}

function replyTextFor(result, branding = {}) {
  if (result.ok) return branding.botSuccessText ?? "✅ You're signed in — head back to your browser tab.";
  // Any gate that could not decide, not only Telegram's: "no access" would be untrue.
  if (result.transient && result.reason !== "telegram_unavailable") {
    return branding.botUnavailableText ?? "Couldn't check your access just now. Scan the same QR code again in a moment.";
  }
  switch (result.reason) {
    case "bad_token":
      return branding.botBadTokenText ?? "That sign-in link looks invalid. Open the sign-in page again and scan the new QR code.";
    case "telegram_unavailable":
      return branding.botUnavailableText ?? "Telegram couldn't verify your access just now. Scan the same QR code again in a moment.";
    case "unknown_or_used":
      return branding.botExpiredText ?? "That sign-in link has expired or was already used. Refresh the sign-in page for a new QR code.";
    default:
      return branding.botDeniedText ?? "You're not authorized to sign in to this app.";
  }
}

/**
 * `value` if it is a path on this site, else null. It must start with a single "/", since "//host"
 * and "/\\host" are protocol-relative URLs to another site in browsers. Backslashes and control
 * characters are refused outright: browsers rewrite or strip them before resolving.
 */
export function sameSitePath(value) {
  if (typeof value !== "string" || !value.startsWith("/")) return null;
  if (value[1] === "/" || /[\u0000-\u001f\u007f\\]/.test(value)) return null;
  return value;
}

function returnPathOf(request) {
  if (request.method !== "GET" && request.method !== "HEAD") return undefined;
  try {
    const url = new URL(request.url);
    return sameSitePath(url.pathname + url.search) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether this is a script on a page of ours fetching, not a link, a form, a frame or another site.
 * Browsers say so in Sec-Fetch-*, which a page cannot forge. One too old to send them is told apart by
 * Accept: a navigation asks for text/html and `fetch` does not. (Older browsers' cross-site
 * subresources need no check: they do not store a SameSite cookie from one.) Same-site is allowed, for
 * a sign-in page on a sibling subdomain.
 */
function isPageFetch(request) {
  const mode = request.headers.get("Sec-Fetch-Mode");
  const site = request.headers.get("Sec-Fetch-Site");
  if (mode === null && site === null) return !(request.headers.get("Accept") ?? "").includes("text/html");
  return mode !== "navigate" && site !== "cross-site";
}

/** Headers that say who may show a page in a frame. X-Frame-Options covers browsers without CSP, where it can. */
export function framingHeaders(frameAncestors) {
  const legacy = { "'none'": "DENY", "'self'": "SAMEORIGIN" }[frameAncestors.trim()];
  return {
    "Content-Security-Policy": `frame-ancestors ${frameAncestors.trim()}`,
    ...(legacy ? { "X-Frame-Options": legacy } : {}),
  };
}

/** Mint-time context, echoed back by the bot so the user can see what they are signing into. */
function describeClient(request) {
  return {
    ip: clientIp(request),
    userAgent: request.headers.get("User-Agent")?.slice(0, MAX_USER_AGENT_LENGTH) || null,
    origin: safeOrigin(request.url),
    at: new Date().toISOString(),
  };
}

function safeOrigin(url) {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

/** The origin of `value` if it is an absolute https URL, else null. */
function httpsOriginOf(value) {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

export function jsonResponse(data, status = 200, extraHeaders) {
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  if (extraHeaders) for (const [key, value] of extraHeaders.entries()) headers.append(key, value);
  return new Response(JSON.stringify(data), { status, headers });
}

function joinPath(base, segment) {
  const trimmed = base.endsWith("/") ? base.slice(0, -1) : base;
  return `${trimmed}/${segment}`;
}
