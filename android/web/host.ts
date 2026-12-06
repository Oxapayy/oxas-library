// Runs the library's provider operations on the device itself, with the same provider code as the
// desktop app. The web client sends these to the hosted service when it runs in a browser;
// in the Android apps it calls window.__oxaNative.provider instead (see web/src/bridge.ts).
import { Provider } from "../../desktop/src/providers";
import { metadataSearch } from "../../desktop/src/metadata";
import { kinds, ordinal } from "../../desktop/src/model";
import { toVTT } from "../../desktop/src/captions";
import { cleanHeaders, local, request } from "./network";

const credentialKeys = ["endpoint", "username", "password", "token", "userID", "guideURL"] as const;

// A new provider for every operation, as on the desktop and the hosted service, so each operation
// gets its own response budget. What a provider discovers (a website's manifest, a server session)
// is returned with the source and its credentials, and the bridge stores it for the next call.
function prepare(rawSource: any, rawCredentials: any) {
  if (!rawSource || !rawCredentials || !kinds.includes(rawSource.kind)) throw Error("Choose a supported source.");
  const credentials: any = Object.fromEntries(credentialKeys.map((k) => [k, String(rawCredentials[k] || "")]));
  const source = { ...rawSource, allowInsecureStreams: true };
  return { source, credentials, api: new Provider(source, credentials) };
}

const sameOrigin = (a: string, b: string) => {
  try { return new URL(a).origin === new URL(b).origin; } catch { return false; }
};

/**
 * Plex serves artwork only with the account token, which the web view cannot send as a header.
 * Same-origin Plex artwork is mapped to a URL carrying the token. The bridge keeps this map in
 * memory only, so the token never reaches saved or synced library data.
 */
function artwork(source: any, credentials: any, result: any) {
  const art: Record<string, string> = {};
  if (source.kind !== "Plex" || !credentials.token) return art;
  const rows = [
    ...(Array.isArray(result) ? result : []),
    ...(Array.isArray(result?.items) ? result.items : []),
    ...(Array.isArray(result?.episodes) ? result.episodes : []),
    ...(result?.media && typeof result.media === "object" ? [result.media] : []),
    ...(result && typeof result === "object" && !Array.isArray(result) ? [result] : []),
  ];
  for (const row of rows) {
    for (const raw of [row?.poster, row?.backdrop]) {
      if (typeof raw !== "string" || art[raw] || !sameOrigin(raw, credentials.endpoint)) continue;
      const u = new URL(raw);
      u.searchParams.set("X-Plex-Token", credentials.token);
      art[raw] = u.href;
    }
  }
  return art;
}

/**
 * Fetches the subtitle file and converts SRT to WebVTT, as the desktop app does, because
 * Android's player reads side-loaded subtitles as WebVTT. A failed download only drops subtitles.
 */
async function caption(raw: string, source: any, stream: string, headers: any, publicOnly: boolean) {
  try {
    const r = await request(raw, {
      source,
      media: true,
      publicOnly,
      // Source credentials go only to the server that also serves the video.
      headers: sameOrigin(raw, stream) ? headers : cleanHeaders(headers, false),
      limit: 2 * 1024 * 1024,
    });
    if (r.status < 200 || r.status >= 300) return "";
    return toVTT(r.data.toString());
  } catch {
    return "";
  }
}

async function operation(body: any) {
  const { source, credentials, api } = prepare(body.source, body.credentials);
  const m = body.media;
  let result: any;
  switch (body.operation) {
    case "metadataSearch":
      if (typeof body.token !== "string" || !body.token) throw Error("Add a valid metadata read token in Settings.");
      result = await metadataSearch(String(body.query || "").slice(0, 200), body.kind, body.token);
      break;
    case "catalog": result = await api.catalog(); break;
    case "detail": result = await api.detail(m); break;
    case "episodes": result = await api.episodes(m, body.season == null ? undefined : ordinal(body.season)); break;
    case "sources": result = await api.sources(m); break;
    case "search": result = await api.search(String(body.query || "").trim().slice(0, 200)); break;
    case "page": result = await api.page(body.page, await api.discover()); break;
    case "playback": {
      const language = ["en", "de", "off"].includes(body.subtitleLanguage) ? body.subtitleLanguage : "en";
      const play: any = await api.playback(m, body.choice, false, language);
      // A source on the internet may not lead the player to addresses in the local network.
      const publicOnly = !local(new URL(api.base).hostname);
      const headers = play.headers || {};
      result = { media: play.media, choice: play.choice, url: play.url, format: play.format, headers, publicOnly, direct: true };
      if (play.media?.subtitleURL && language !== "off") {
        const text = await caption(play.media.subtitleURL, source, play.url, headers, publicOnly);
        if (text) result.captionText = text;
      }
      break;
    }
    default:
      throw Error("Unsupported library operation.");
  }
  return {
    result,
    source: (api as any).source || source,
    credentials: (api as any).credentials || credentials,
    artwork: artwork(source, credentials, result),
  };
}

(window as any).__oxaNative = {
  // The TV app gets remote navigation; the phone and tablet app is touch first.
  tv: document.documentElement.dataset.flavor === "tv",
  openExternal(url: string) {
    (window as any).OxaNative?.openExternal?.(url);
  },
  async provider(body: any) {
    try {
      return { status: 200, data: await operation(body) };
    } catch (error: any) {
      return { status: 422, data: { error: String(error?.message || "The source request could not complete. Retry or choose another server.").slice(0, 280) } };
    }
  },
};
