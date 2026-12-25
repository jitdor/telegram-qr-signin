// Hand-written types. The package itself is plain ESM JavaScript with no build step — these exist
// so TypeScript consumers get completion and checking without the package needing a compiler.

export interface TelegramUser {
  id: number;
  first_name?: string;
  last_name?: string;
  username?: string;
}

export interface AuthUser {
  id: number;
  first_name: string;
  last_name: string;
  username: string;
}

export interface ClientContext {
  ip: string | null;
  userAgent: string | null;
  origin: string | null;
  at: string;
}

export interface LoginRecord {
  token: string;
  namespace: string;
  status: "pending" | "confirmed";
  user: AuthUser | null;
  createdAt: number;
  expiresAt: number;
  confirmedAt?: number | null;
  client?: ClientContext | null;
}

export interface LoginStore {
  create(record: { token: string; namespace: string; expiresAt: number; client?: ClientContext | null }): Promise<void>;
  get(token: string, namespace: string): Promise<LoginRecord | null>;
  /** Must return true only if the record was still pending, and must be atomic against itself. */
  confirm(token: string, namespace: string, user: AuthUser): Promise<boolean>;
  /**
   * Removes a *confirmed* record and returns it, or returns null if there was none. Must be atomic
   * against itself, so two concurrent polls cannot both redeem one sign-in. Optional for
   * compatibility; without it the provider falls back to a non-atomic get + remove.
   */
  consume?(token: string, namespace: string): Promise<LoginRecord | null>;
  remove(token: string, namespace: string): Promise<void>;
  /** Optional housekeeping. KV expires records itself and has none. */
  sweep?(): Promise<void> | void;
}

export declare class MemoryLoginStore implements LoginStore {
  constructor();
  create(record: { token: string; namespace: string; expiresAt: number; client?: ClientContext | null }): Promise<void>;
  get(token: string, namespace: string): Promise<LoginRecord | null>;
  confirm(token: string, namespace: string, user: AuthUser): Promise<boolean>;
  consume(token: string, namespace: string): Promise<LoginRecord | null>;
  remove(token: string, namespace: string): Promise<void>;
  sweep(): void;
}

export declare class D1LoginStore implements LoginStore {
  constructor(db: unknown, options?: { table?: string; sweepAfterSeconds?: number });
  create(record: { token: string; namespace: string; expiresAt: number; client?: ClientContext | null }): Promise<void>;
  get(token: string, namespace: string): Promise<LoginRecord | null>;
  confirm(token: string, namespace: string, user: AuthUser): Promise<boolean>;
  consume(token: string, namespace: string): Promise<LoginRecord | null>;
  remove(token: string, namespace: string): Promise<void>;
  sweep(): Promise<void>;
}

export declare class KVLoginStore implements LoginStore {
  constructor(kv: unknown, options?: { prefix?: string });
  create(record: { token: string; namespace: string; expiresAt: number; client?: ClientContext | null }): Promise<void>;
  get(token: string, namespace: string): Promise<LoginRecord | null>;
  confirm(token: string, namespace: string, user: AuthUser): Promise<boolean>;
  consume(token: string, namespace: string): Promise<LoginRecord | null>;
  remove(token: string, namespace: string): Promise<void>;
}

export interface TelegramApi {
  call(method: string, payload: unknown): Promise<any>;
  getChatMember?(chatId: string | number, userId: number): Promise<any>;
  sendMessage?(chatId: string | number, text: string, extra?: object): Promise<any>;
  deleteMessage?(chatId: string | number, messageId: number): Promise<any>;
}

export declare class TelegramClient implements TelegramApi {
  constructor(token: string, options?: { apiBase?: string; fetchImpl?: typeof fetch });
  call(method: string, payload: unknown): Promise<any>;
  getChatMember(chatId: string | number, userId: number): Promise<any>;
  sendMessage(chatId: string | number, text: string, extra?: object): Promise<any>;
  deleteMessage(chatId: string | number, messageId: number): Promise<any>;
}

/** "refresh" is passed only by the OIDC provider, on a refresh-token grant. */
export type GateStage = "confirm" | "poll" | "session" | "refresh";

export interface GateContext {
  telegram: TelegramApi | null;
  request?: Request;
  stage: GateStage;
}

/**
 * `transient: true` on a refusal means the gate could not decide (e.g. Telegram was unreachable) as
 * opposed to deciding "no". The built-in `chatMember` gate sets it on API errors; callers then
 * answer 503 / "try again" instead of clearing sessions or revoking refresh tokens.
 */
export type GateResult = boolean | { ok: boolean; reason?: string; transient?: boolean };
export type Gate = (user: { id: number; username?: string }, ctx: GateContext) => Promise<GateResult> | GateResult;

export declare function anyUser(): Gate;
export declare function chatMember(options: {
  chatId: string | number;
  statuses?: Set<string>;
  onError?: (err: unknown) => void;
}): Gate;
export declare function chatMemberOfAny(
  chatIds: string | Array<string | number>,
  options?: { statuses?: Set<string>; onError?: (err: unknown) => void }
): Gate;
export declare function chatMemberOfAll(
  chatIds: string | Array<string | number>,
  options?: { statuses?: Set<string>; onError?: (err: unknown) => void }
): Gate;
export declare function allowlist(ids: string | Array<string | number>): Gate;
export declare function denylist(ids: string | Array<string | number>): Gate;
export declare function every(...gates: Gate[]): Gate;
export declare function some(...gates: Gate[]): Gate;
export declare function parseIdList(ids: string | Array<string | number>): number[];
export declare function splitList(values: string | Array<string | number>): string[];
export declare function normalize(result: GateResult): { ok: boolean; reason?: string };

/** The same gate builders, grouped — `import { gates } from "telegram-qr-signin"`. */
export declare const gates: {
  anyUser: typeof anyUser;
  chatMember: typeof chatMember;
  chatMemberOfAny: typeof chatMemberOfAny;
  chatMemberOfAll: typeof chatMemberOfAll;
  allowlist: typeof allowlist;
  denylist: typeof denylist;
  every: typeof every;
  some: typeof some;
  normalize: typeof normalize;
  parseIdList: typeof parseIdList;
  splitList: typeof splitList;
};

export interface Branding {
  /** The tab title. Defaults to "Sign in to <name>" when the page knows the site's name. */
  title?: string;
  /**
   * The site's display name: the pass's name, the text beside the mark, and (by its first letter) the
   * mark itself. Wins over the hub's `site.name`; with neither, the page is named after the address
   * it is served from ("courier.example.com" becomes "Courier").
   */
  siteName?: string;
  /** The title of a link preview, not of the browser tab (that is `title`). "{name}" is the site's name. */
  previewTitle?: string;
  /**
   * What link previews (Telegram, Slack, Discord, X, iMessage) and search results say under the title.
   * "{name}" is the site's name.
   */
  description?: string;
  /** Replaces the built-in link-preview card: an absolute https URL, or a path on this site. */
  previewImage?: string;
  /** Headline, first line. */
  heading?: string;
  /** Headline, second line, on a computer or tablet. */
  scanHeading?: string;
  /** Headline, second line, on a phone about to open Telegram. */
  tapHeading?: string;
  approvedHeading?: string;
  approvedSubheading?: string;
  expiredHeading?: string;
  expiredSubheading?: string;
  deniedHeading?: string;
  deniedSubheading?: string;
  /** Top-left label of the ticket, and the one opposite it. */
  kickerText?: string;
  viaText?: string;
  destinationLabel?: string;
  phoneLabel?: string;
  phoneText?: string;
  codeLabel?: string;
  codeText?: string;
  statusLabel?: string;
  stepLabel?: string;
  /** `{n}` is the step number, 1 while waiting and 3 once signed in. */
  stepText?: string;
  nextLabel?: string;
  nextText?: string;
  /** `{name}` is the site's name. Also the note under the ADMITTED stamp. */
  nextDoneText?: string;
  nextExpiredText?: string;
  nextDeniedText?: string;
  /** What the Status field says while waiting, and on a phone that is about to open Telegram. */
  waitingText?: string;
  readyText?: string;
  /** Status once signed in. */
  successText?: string;
  statusExpiredText?: string;
  statusDeniedText?: string;
  /** Longer messages on the stub when the code expired, or this Telegram account isn't allowed. */
  expiredText?: string;
  deniedText?: string;
  retryText?: string;
  stampText?: string;
  /** Caption under the QR, and the one a phone shows when it is displaying the code for another phone. */
  scanText?: string;
  scanOtherText?: string;
  /** Tooltip and accessible name of the (always clickable) QR. */
  qrLinkTitle?: string;
  /** Link under the QR on a computer that opens the Telegram app there. */
  qrHintText?: string;
  /** Text of the "Open Telegram" button on a phone, and on a tablet held upright. */
  mobileLinkText?: string;
  /** Text of the button on a tablet held sideways. */
  tabletLinkText?: string;
  /** Divider between the QR and the button on a tablet. */
  orScanText?: string;
  tabletTitleText?: string;
  /** Hint under the button. */
  mobileSubtitle?: string;
  /** Phone: switches to the QR, and back to the button. */
  showQrText?: string;
  showAppText?: string;
  /** The line along the bottom: on a computer or tablet, on a phone, and on a phone showing the QR. */
  footText?: string;
  mobileFootText?: string;
  scanFootText?: string;
  /** Heading on the page a phone sees when it opens a QR whose code expired or was used. */
  scanEndedHeading?: string;
  /** Text under `scanEndedHeading`. */
  scanEndedText?: string;
  /** OIDC consent screen: headline (`{name}` in the second line is the app's name), the ticket's top-left label and the warning. */
  consentHeading?: string;
  consentSubheading?: string;
  consentKickerText?: string;
  consentWarnText?: string;
  signedInAsLabel?: string;
  returnsLabel?: string;
  accessLabel?: string;
  allowText?: string;
  denyText?: string;
  consentFootText?: string;
  /** OIDC error page: the headline, the label before the code and the reassurance underneath. */
  errorHeading?: string;
  errorCodeLabel?: string;
  errorNoteText?: string;
  /** The page colour. Text on it is dark or white, whichever is more legible. */
  accent?: string;
  /** Replaces the mark in the top-left corner. */
  logoHtml?: string;
  footerHtml?: string;
  /** Extra tags for <head>. A <link> with rel icon, apple-touch-icon, mask-icon or manifest here replaces the built-in tab icon. */
  headHtml?: string;
  /**
   * The site's icons, each an href of your own. The built-in tab icon (the site's letter on a dark tile) is drawn
   * only when the app supplies no icon of any kind, in `headHtml` or here; `favicon: false` turns it off. Links in
   * `headHtml` win over these.
   */
  favicon?: string | false;
  /** The iOS home-screen icon (`<link rel="apple-touch-icon">`). */
  appleTouchIcon?: string;
  /** The web app manifest (`<link rel="manifest">`), which carries the Android install icons. */
  manifest?: string;
  botSuccessText?: string;
  botBadTokenText?: string;
  botExpiredText?: string;
  botDeniedText?: string;
  /** The bot's reply when the gate could not decide (an outage), other than Telegram being unreachable. */
  botUnavailableText?: string;
}

export interface QrOptions {
  cellSize?: number;
  margin?: number;
  dark?: string;
  light?: string;
  errorCorrection?: "L" | "M" | "Q" | "H";
  label?: string;
}

export interface SessionOptions {
  secret?: string;
  cookieName?: string;
  maxAgeSeconds?: number;
  keyLabel?: string;
  sameSite?: "Strict" | "Lax" | "None";
  secure?: boolean;
  path?: string;
  domain?: string;
}

export interface SessionCodec {
  cookieName: string;
  maxAgeSeconds: number;
  sign(claims: object, ttlSeconds?: number): Promise<string>;
  verify(cookieValue: string | null): Promise<Record<string, any> | null>;
  cookieHeader(value: string, maxAge?: number): string;
  clearCookieHeader(): string;
  read(request: Request): string | null;
}

export declare function createSessionCodec(options: SessionOptions & { secret: string }): SessionCodec;
export declare function parseCookies(header: string | null): Record<string, string>;
export declare const DEFAULT_MAX_AGE_SECONDS: number;

export interface TelegramQrAuthConfig {
  botToken?: string;
  botUsername: string;
  store: LoginStore;
  namespace?: string;
  authorize?: Gate;
  telegram?: TelegramApi;
  session?: SessionOptions;
  tokenTtlSeconds?: number;
  tokenBytes?: number;
  basePath?: string;
  redirectTo?: string;
  pollIntervalMs?: number;
  branding?: Branding;
  qr?: QrOptions;
  /**
   * Opt-in. An https origin you serve this app at, e.g. "https://app.example.com". The QR then
   * encodes https://<qrOrigin><basePath>/q/<token>, which redirects to the t.me deep link.
   * Unset (the default), the QR encodes the t.me deep link itself.
   */
  qrOrigin?: string;
  /** May return a string or a promise of one. */
  renderLoginPage?: (params: RenderLoginPageParams) => string | Promise<string>;
  claims?: (user: AuthUser) => Record<string, unknown>;
  captureClient?: boolean;
  allowAssertions?: boolean;
  /**
   * Who may show the sign-in page in a frame, as a CSP `frame-ancestors` value: "'self'",
   * "https://portal.example.com". Default "'none'".
   */
  frameAncestors?: string;
  now?: () => number;
}

export interface RenderLoginPageParams {
  /** What the page polls with. It collects the session, so keep it in the page: never in a QR, a link or a log. */
  token: string;
  /** https://t.me/<bot>?start=<payload>. */
  deepLink: string;
  /** tg://resolve?domain=<bot>&start=<payload> — what the button and a click on the QR open. */
  appLink?: string;
  /** What `qrSvg` encodes: `deepLink`, or https://<qrOrigin>/auth/q/<token> when `qrOrigin` is set. */
  qrLink?: string;
  qrSvg: string;
  error?: string;
  pollPath: string;
  /** Where the app serves the bundled fonts from (`auth.paths.fonts`). Without it the page uses system fonts. */
  fontsPath?: string;
  /** Where the app serves the link-preview card from (`auth.paths.preview`). Without it the preview has no image. */
  previewPath?: string;
  pollIntervalMs?: number;
  branding?: Branding;
  redirectTo?: string;
  /** The origin the page is being served from, when the request is known. */
  origin?: string;
  /**
   * Which site this is, for pages that say so. `name` is the pass's name, the mark's letter and the
   * title ("Sign in to <name>", unless `branding.title` is set); `host` is the address shown top
   * right and as the destination. The host falls back to `origin`, and the name to `branding.siteName`.
   */
  site?: { name?: string; host?: string };
}

export interface SessionClaims extends Record<string, unknown> {
  id: number;
  name: string;
  username?: string;
  /** Unix seconds when the QR sign-in that minted this session completed. Absent on older cookies. */
  iat?: number;
  exp: number;
}

export interface BeginLoginResult {
  /**
   * What this browser polls with. It collects the session, so keep it to this browser: never in a QR,
   * a link or a log. What the QR carries, and anyone may see, is `payload`.
   */
  token: string;
  /** https://t.me/<bot>?start=<payload> */
  deepLink: string;
  /** tg://resolve?domain=<bot>&start=<payload> */
  appLink: string;
  /** What `svg` encodes: `deepLink`, or https://<qrOrigin>/auth/q/<token> when `qrOrigin` is set. */
  qrLink: string;
  payload: string;
  svg: string;
  expiresIn: number;
}

export interface ConfirmResult {
  ok: boolean;
  reason: string | null;
  user: AuthUser | null;
  client?: ClientContext | null;
  /** On a refusal: the gate could not decide, so scanning the same QR again may work. */
  transient?: boolean;
}

export type GuardResult =
  | { ok: true; session: SessionClaims }
  | { ok: false; reason: string; response: Response };

export interface TelegramQrAuth {
  namespace: string;
  basePath: string;
  paths: { poll: string; login: string; logout: string; qr: string; scan: string; fonts: string; preview: string };
  cookieName: string;
  tokenTtlSeconds: number;

  beginLogin(options?: { request?: Request }): Promise<BeginLoginResult>;
  parseStartPayload(input: string): string | null;
  confirm(args: { token: string; user: TelegramUser }): Promise<ConfirmResult>;
  handleStart(args: { text: string; from: TelegramUser }): Promise<
    ({ matched: false } | ({ matched: true; replyText: string } & ConfirmResult))
  >;
  poll(request: Request): Promise<Response>;
  /** GET `${paths.scan}/<token>`: 302 to the t.me deep link while the code is live, else a "code ended" page. */
  scan(request: Request): Promise<Response>;
  getSession(request: Request): Promise<SessionClaims | null>;
  verifyAssertion(assertion: string | null): Promise<SessionClaims | null>;
  guard(
    request: Request,
    options?: {
      onDenied?: (session: SessionClaims, reason: string) => Promise<Response | undefined> | Response | undefined;
      /** Where to return after sign-in. Same-site paths only; defaults to the requested path for GET/HEAD. */
      redirectTo?: string;
    }
  ): Promise<GuardResult>;
  loginPage(options?: { error?: string; request?: Request; redirectTo?: string }): Promise<string>;
  loginResponse(options?: { error?: string; status?: number; request?: Request; clearCookie?: boolean; redirectTo?: string }): Promise<Response>;
  logoutResponse(options?: { redirectTo?: string; clearSiteData?: boolean }): Response;
  handle(request: Request): Promise<Response | null>;
  deepLinkFor(token: string): string;
  appLinkFor(token: string): string;
  qrLinkFor(token: string): string;

  store: LoginStore;
  telegram: TelegramApi | null;
  session: SessionCodec;
  authorize: Gate;
}

export declare function createTelegramQrAuth(config: TelegramQrAuthConfig): TelegramQrAuth;
/** "pending" | "confirmed" | "expired" | "invalid" | "denied" | "unavailable" (503: keep polling) */
export declare const POLL_STATUSES: readonly string[];
/** "X-Telegram-Qr-Auth" — set to "login" on every sign-in page response. */
export declare const LOGIN_PAGE_HEADER: string;
export declare function sameSitePath(value: unknown): string | null;
export declare function jsonResponse(data: unknown, status?: number, extraHeaders?: Headers): Response;

export interface StartHandlerOptions {
  telegram?: TelegramApi;
  deleteCommandMessage?: boolean;
  showClientContext?: boolean;
  /** Say how to get back to the sign-in page's browser, when it was a phone or tablet. Default true. */
  showReturnHint?: boolean;
  onSignIn?: (user: AuthUser, result: ConfirmResult) => void | Promise<void>;
}

export declare function createStartHandler(auth: TelegramQrAuth, options?: StartHandlerOptions): (update: any) => Promise<boolean>;
export declare function createWebhookHandler(
  auth: TelegramQrAuth,
  options?: StartHandlerOptions & {
    /** The `secret_token` given to setWebhook. Required, unless `allowUnverifiedWebhook` is true. */
    secretToken?: string;
    /** Accept updates with no secret: only when something in front already checks they come from Telegram. */
    allowUnverifiedWebhook?: boolean;
    onUnhandled?: (update: any) => void | Promise<void>;
    /** Called when handling an update throws. Defaults to console.error; the webhook still answers 200. */
    onError?: (err: unknown, update: any) => void | Promise<void>;
  }
): (request: Request) => Promise<Response>;

export declare function qrSvg(text: string, options?: QrOptions): string;
export declare function qrDataUri(text: string, options?: QrOptions): string;
export declare function renderLoginPage(params: RenderLoginPageParams): string;
export declare function appLinkFromDeepLink(deepLink: string): string;

export interface PollTexts {
  success?: string;
  expired?: string;
  denied?: string;
  retry?: string;
}

export interface PollIds {
  /** Element whose text shows progress. */
  status?: string | null;
  /** Element whose contents become a "new QR code" button on expiry. */
  qr?: string | null;
  /** Elements hidden once the sign-in is over. */
  hide?: string[];
}

/** JavaScript source for a `<script>` element on a custom sign-in page. */
export declare function pollScript(params: {
  token: string;
  pollPath: string;
  redirectTo?: string;
  pollIntervalMs?: number;
  texts?: PollTexts;
  ids?: PollIds;
}): string;
export declare const DEFAULT_POLL_TEXTS: Required<PollTexts>;
export declare const DEFAULT_POLL_IDS: { status: string; qr: string; hide: string[] };
export declare const DEFAULT_BRANDING: Required<Branding>;
export declare function escapeHtml(text: unknown): string;

export declare function displayName(user: TelegramUser | null | undefined): string;
export declare function toAuthUser(user: TelegramUser): AuthUser;
export declare function isChatMember(
  telegram: TelegramApi,
  chatId: string | number,
  userId: number,
  options?: { statuses?: Set<string>; onError?: (err: unknown) => void }
): Promise<boolean>;
export declare const MEMBER_STATUSES: Set<string>;

export declare function hmacSha256(keyBytes: Uint8Array, message: string): Promise<Uint8Array>;
export declare function toHex(bytes: Uint8Array | number[]): string;
export declare function timingSafeEqualHex(a: string, b: string): boolean;
export declare function base64UrlEncode(bytes: Uint8Array): string;
export declare function base64UrlDecode(str: string): Uint8Array;
export declare function randomToken(byteLength?: number): string;
export declare function tokenPattern(byteLength?: number): RegExp;
