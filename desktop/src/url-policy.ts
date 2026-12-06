import type { Source } from "./model";

// Address and header rules shared by the desktop app and the TV app. No Node APIs here,
// so the same rules run in Electron's main process and inside the Android TV web view.
export function local(host: string) {
  host = host.toLowerCase().replace(/^\[|\]$/g, "");
  if (
    host === "localhost" ||
    host.endsWith(".local") ||
    (!host.includes(".") && !host.includes(":"))
  )
    return true;
  if (host === "::1" || (/^(fc|fd|fe80:)/.test(host) && host.includes(":")))
    return true;
  const p = host.split(".").map(Number);
  return (
    p.length === 4 &&
    (p[0] === 10 ||
      p[0] === 127 ||
      (p[0] === 192 && p[1] === 168) ||
      (p[0] === 172 && p[1] >= 16 && p[1] <= 31) ||
      (p[0] === 169 && p[1] === 254))
  );
}
export function urlCheck(
  raw: string,
  source: Partial<Source> = {},
  media = false,
) {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw Error("Enter a valid HTTP or HTTPS URL.");
  }
  if (
    !["https:", "http:"].includes(u.protocol) ||
    u.username ||
    u.password ||
    !u.hostname ||
    raw.length > 16384
  )
    throw Error("Use HTTP/HTTPS without embedded credentials.");
  if (
    u.protocol === "http:" &&
    !media &&
    !(source.allowHTTP && local(u.hostname))
  )
    throw Error(
      "Use HTTPS for this server, or allow local HTTP for a server on your home network.",
    );
  return u;
}
export function cleanHeaders(headers: any, allowAuth = false) {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(headers || {})) {
    if (typeof v !== "string" || v.length > 16384 || /[\r\n]/.test(v)) continue;
    if (
      [
        "accept",
        "content-type",
        "user-agent",
        "referer",
        "origin",
        "range",
        "depth",
        "accept-language",
        "if-none-match",
        "if-modified-since",
      ].includes(k.toLowerCase()) ||
      (allowAuth &&
        [
          "authorization",
          "x-emby-token",
          "x-plex-token",
          "x-emby-authorization",
        ].includes(k.toLowerCase()))
    )
      out[k] = v;
  }
  return out;
}
