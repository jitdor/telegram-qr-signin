// The caller's address, for showing to a person or writing to a log.
//
// Behind Cloudflare, CF-Connecting-IP is set by the platform. Anywhere else both headers below are
// whatever the caller sent, unless a proxy of yours overwrites them. So a value is only ever accepted if it
// has the shape of an IP address: free text here would end up in the bot's message to the person
// signing in, where it could carry a link, or be long enough for Telegram to refuse the message.

const IPV4_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;
const IPV6_RE = /^(?=(?:[^:]*:){2})[0-9A-Fa-f:]{2,39}(?:\d{1,3}(?:\.\d{1,3}){3})?$/;

/** `value` if it has the shape of an IPv4 or IPv6 address, else null. */
export function ipOrNull(value) {
  if (typeof value !== "string") return null;
  const ip = value.trim();
  return ip.length <= 45 && (IPV4_RE.test(ip) || IPV6_RE.test(ip)) ? ip : null;
}

/** The address the request came from, as the platform or proxy reports it, or null. */
export function clientIp(request) {
  const header = request.headers.get("CF-Connecting-IP") || request.headers.get("X-Forwarded-For") || "";
  return ipOrNull(header.split(",")[0]);
}
