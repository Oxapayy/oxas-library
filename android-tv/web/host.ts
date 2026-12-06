// Runs the library's provider operations on the TV itself, with the same provider code as the
// desktop app. The web client sends these to the hosted service when it runs in a browser;
// on the TV it calls window.__oxaNative.provider instead (see web/src/bridge.ts).
import { Provider } from "../../desktop/src/providers";
import { metadataSearch } from "../../desktop/src/metadata";
import { kinds, ordinal } from "../../desktop/src/model";

const credentialKeys = ["endpoint", "username", "password", "token", "userID", "guideURL"] as const;
// One provider per source, so discovered state (website manifests, sessions) is reused between calls.
const providers = new Map<string, { key: string; api: Provider }>();

function prepare(rawSource: any, rawCredentials: any) {
  if (!rawSource || !rawCredentials || !kinds.includes(rawSource.kind)) throw Error("Choose a supported source.");
  const credentials: any = Object.fromEntries(credentialKeys.map((k) => [k, String(rawCredentials[k] || "")]));
  const source = { ...rawSource, allowInsecureStreams: true };
  const key = JSON.stringify([source, credentials]);
  const cached = providers.get(source.id);
  if (cached && cached.key === key) return { source, credentials, api: cached.api };
  const api = new Provider(source, credentials);
  providers.set(source.id, { key, api });
  return { source, credentials, api };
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
      result = { media: play.media, choice: play.choice, url: play.url, format: play.format, headers: play.headers || {}, direct: true };
      if (play.media?.subtitleURL && language !== "off") result.caption = play.media.subtitleURL;
      break;
    }
    default:
      throw Error("Unsupported library operation.");
  }
  return { result, source: (api as any).source || source, credentials: (api as any).credentials || credentials, artwork: {} };
}

(window as any).__oxaNative = {
  async provider(body: any) {
    try {
      return { status: 200, data: await operation(body) };
    } catch (error: any) {
      return { status: 422, data: { error: String(error?.message || "The source request could not complete. Retry or choose another server.").slice(0, 280) } };
    }
  },
};
