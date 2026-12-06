// Intro and end-credits times for episodes, and the order in which servers are
// tried for the next episode. Pure code without Node or DOM imports: the desktop
// main process, the browser client and the Android app all use it with their own
// network function.
//
// Times come from public, keyless databases that are called from the user's
// device, never through a central server (TheIntroDB's terms require that):
//   - anime: AniSkip (api.aniskip.com), keyed by MyAnimeList id, found through
//     the ARM id mapping (arm.haglund.dev) from the TMDB or IMDb id
//   - other shows: TheIntroDB (api.theintrodb.org), keyed by TMDB or IMDb id
// A source's own markers (an addon's resolve output, Plex, Jellyfin, Emby) are
// exact for the file being played and always win over these.

export type Markers = {
  introStart?: number;
  introEnd?: number;
  creditsStart?: number;
  /** Length of the release the credits time was measured on, in seconds. */
  length?: number;
  source?: string;
};

export type EpisodeRef = {
  tmdb?: string;
  imdb?: string;
  season: number;
  episode: number;
  /** Episode number counted across all seasons, when the season sizes are known. */
  absolute?: number;
};

/** Returns parsed JSON, or null when the request fails or finds nothing. */
export type FetchJSON = (url: string) => Promise<any | null>;

const finite = (v: any) =>
  typeof v === "number" && Number.isFinite(v) ? v : undefined;
const positiveInt = (v: any) => {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  return Number.isInteger(n) && n > 0 && n <= 100000 ? (n as number) : undefined;
};

/** The series part of an addon id such as "46260:1:5" or "tt0409591:1:5". */
function seriesID(value: any, pattern: RegExp) {
  if (typeof value !== "string") return undefined;
  const head = value.split(":")[0].trim();
  return pattern.test(head) ? head : undefined;
}

/**
 * The ids and numbers needed to look up an episode, from the episode itself and,
 * when it has them, its series (for the season sizes and missing ids).
 */
export function episodeRef(m: any, series?: any): EpisodeRef | null {
  if (!m || m.kind !== "episode") return null;
  const season = positiveInt(m.season),
    episode = positiveInt(m.episode);
  if (!season || !episode) return null;
  const own = m.websiteItem?.ids || {},
    parent = series?.websiteItem?.ids || {};
  const tmdb =
    seriesID(own.tmdb, /^\d{1,9}$/) ?? seriesID(parent.tmdb, /^\d{1,9}$/);
  const imdb =
    seriesID(own.imdb, /^tt\d{5,10}$/) ?? seriesID(parent.imdb, /^tt\d{5,10}$/);
  if (!tmdb && !imdb) return null;
  return {
    tmdb,
    imdb,
    season,
    episode,
    absolute: absoluteEpisode(series?.websiteItem?.seasons, season, episode),
  };
}

/** Episode number across seasons, when every earlier season's size is known. */
export function absoluteEpisode(
  seasons: any[] | undefined,
  season: number,
  episode: number,
) {
  if (season === 1) return episode;
  if (!Array.isArray(seasons)) return undefined;
  let total = 0;
  for (let n = 1; n < season; n++) {
    const count = positiveInt(seasons.find((s) => s?.number === n)?.count);
    if (!count) return undefined;
    total += count;
  }
  // Some catalogs number episodes across the whole show inside each season
  // (TMDB's Naruto has season 3 starting at episode 105); keep those as they are.
  const own = positiveInt(seasons.find((s) => s?.number === season)?.count);
  if (episode > total && (own ? episode > own : true) && episode <= total + (own ?? episode))
    return episode;
  return total + episode;
}

const ARM = "https://arm.haglund.dev/api/v2";
const ANISKIP = "https://api.aniskip.com/v2/skip-times";
const INTRODB = "https://api.theintrodb.org/v4/media";

/** The MyAnimeList entry and episode number for an episode, if it is anime. */
async function animeEpisode(ref: EpisodeRef, fetchJSON: FetchJSON) {
  const url = ref.tmdb
    ? `${ARM}/themoviedb?id=${encodeURIComponent(ref.tmdb)}`
    : `${ARM}/imdb?id=${encodeURIComponent(ref.imdb!)}`;
  const rows = await fetchJSON(url);
  if (!Array.isArray(rows)) return null;
  const tv = rows.filter(
    (x) =>
      positiveInt(x?.myanimelist) &&
      ["TV", "ONA", "OVA"].includes(String(x?.media || "TV").toUpperCase()),
  );
  // One MyAnimeList entry per TMDB season: the episode number stays.
  const perSeason = tv.find((x) => x["themoviedb-season"] === ref.season);
  if (perSeason) return { mal: perSeason.myanimelist as number, episode: ref.episode };
  // One entry for the whole show: episodes are counted across seasons.
  const whole = tv.find((x) => x["themoviedb-season"] == null);
  if (whole && ref.absolute)
    return { mal: whole.myanimelist as number, episode: ref.absolute };
  return null;
}

async function aniSkip(ref: EpisodeRef, fetchJSON: FetchJSON): Promise<Markers | null> {
  const anime = await animeEpisode(ref, fetchJSON);
  if (!anime) return null;
  const body = await fetchJSON(
    `${ANISKIP}/${anime.mal}/${anime.episode}?types[]=op&types[]=ed&types[]=mixed-op&types[]=mixed-ed&episodeLength=0`,
  );
  const results: any[] = Array.isArray(body?.results) ? body.results : [];
  const pick = (...types: string[]) =>
    types.map((t) => results.find((r) => r?.skipType === t)).find(Boolean);
  const op = pick("op", "mixed-op"),
    ed = pick("ed", "mixed-ed");
  const out: Markers = { source: "AniSkip" };
  const opStart = finite(op?.interval?.startTime),
    opEnd = finite(op?.interval?.endTime);
  if (opStart != null && opEnd != null) {
    out.introStart = opStart;
    out.introEnd = opEnd;
  }
  const edStart = finite(ed?.interval?.startTime);
  if (edStart != null) {
    out.creditsStart = edStart;
    out.length = finite(ed?.episodeLength);
  }
  return out.introEnd != null || out.creditsStart != null ? out : null;
}

async function theIntroDB(ref: EpisodeRef, fetchJSON: FetchJSON): Promise<Markers | null> {
  const id = ref.tmdb
    ? `tmdb_id=${encodeURIComponent(ref.tmdb)}`
    : `imdb_id=${encodeURIComponent(ref.imdb!)}`;
  const body = await fetchJSON(
    `${INTRODB}?${id}&season=${ref.season}&episode=${ref.episode}`,
  );
  if (!body || typeof body !== "object") return null;
  // A 0/0 entry means "no segment"; low-confidence entries are guesses.
  const usable = (x: any) =>
    x &&
    !(x.start_ms === 0 && x.end_ms === 0) &&
    !(finite(x.confidence) != null && x.confidence < 0.6);
  const intro = (Array.isArray(body.intro) ? body.intro : []).find(usable),
    credits = (Array.isArray(body.credits) ? body.credits : []).find(usable);
  const out: Markers = { source: "TheIntroDB" };
  const introEnd = finite(intro?.end_ms);
  if (intro && introEnd != null) {
    out.introStart = (finite(intro.start_ms) ?? 0) / 1000;
    out.introEnd = introEnd / 1000;
  }
  const creditsStart = finite(credits?.start_ms);
  if (creditsStart) {
    out.creditsStart = creditsStart / 1000;
    const group = finite(body.group_duration_ms);
    if (group) out.length = group / 1000;
  }
  return out.introEnd != null || out.creditsStart != null ? out : null;
}

const cache = new Map<string, Promise<Markers | null>>();

/** Looks up intro and credits times. Never throws; unknown episodes give null. */
export function lookupMarkers(
  ref: EpisodeRef | null,
  fetchJSON: FetchJSON,
): Promise<Markers | null> {
  if (!ref) return Promise.resolve(null);
  const key = `${ref.tmdb || ref.imdb}:${ref.season}:${ref.episode}:${ref.absolute ?? ""}`;
  let pending = cache.get(key);
  if (!pending) {
    const safe = async (f: () => Promise<Markers | null>) => {
      try {
        return await f();
      } catch {
        return null;
      }
    };
    pending = (async () => {
      const anime = await safe(() => aniSkip(ref, fetchJSON));
      if (anime?.introEnd != null && anime.creditsStart != null) return anime;
      const other = await safe(() => theIntroDB(ref, fetchJSON));
      return mergeMarkers(anime, other);
    })();
    cache.set(key, pending);
    // A failed lookup may work later; only keep answers.
    pending.then((v) => v || cache.delete(key));
    if (cache.size > 500) cache.delete(cache.keys().next().value!);
  }
  return pending;
}

/** Fills each missing field from the next set; the first set wins. */
export function mergeMarkers(...sets: (Markers | null | undefined)[]): Markers | null {
  const out: Markers = {};
  for (const s of sets) {
    if (!s) continue;
    if (out.introEnd == null && s.introEnd != null) {
      out.introStart = s.introStart ?? 0;
      out.introEnd = s.introEnd;
    }
    if (out.creditsStart == null && s.creditsStart != null) {
      out.creditsStart = s.creditsStart;
      out.length = s.length;
    }
    out.source ??= s.source;
  }
  return out.introEnd != null || out.creditsStart != null ? out : null;
}

/**
 * The times that apply to the video being played. Credits measured on a longer
 * or shorter release are only moved when that is safe; times that cannot be
 * right for this video (an intro in the second half, credits in the first) are
 * dropped.
 */
export function applyMarkers(markers: Markers | null | undefined, duration: number) {
  const out: { introStart?: number; introEnd?: number; creditsStart?: number } = {};
  if (!markers) return out;
  const known = Number.isFinite(duration) && duration > 0;
  const start = Math.max(0, finite(markers.introStart) ?? 0),
    end = finite(markers.introEnd);
  if (
    end != null &&
    end - start >= 10 &&
    (!known || (end < duration * 0.5 && end < duration - 10))
  ) {
    out.introStart = start;
    out.introEnd = end;
  }
  let credits = finite(markers.creditsStart);
  const length = finite(markers.length);
  if (credits != null && known) {
    // A longer release moves the credits later. A shorter one usually lacks the
    // preview after the credits, so the measured time stays, unless it no longer
    // fits; moving it earlier would cut off the end of the episode.
    const shift = length && Math.abs(duration - length) <= 90 ? duration - length : 0;
    if (shift > 0 || (shift < 0 && credits >= duration - 10)) credits += shift;
    if (credits > duration * 0.5 && credits < duration - 3) out.creditsStart = credits;
  }
  return out;
}

/** When the next-episode countdown starts: at the credits, else near the end. */
export const upNextAt = (duration: number, credits?: number) =>
  credits != null && Number.isFinite(credits) && credits > duration / 2 && credits < duration
    ? credits
    : Math.max(0, duration - Math.max(5, Math.min(30, duration * 0.02)));

/** Whether the "Skip intro" button shows at this position. */
export const inIntro = (
  position: number,
  intro: { introStart?: number; introEnd?: number },
) =>
  intro.introEnd != null &&
  position >= (intro.introStart ?? 0) &&
  position < intro.introEnd - 1;

const languagesKey = (c: any) => JSON.stringify(Array.isArray(c?.languages) ? c.languages : []);
const host = (c: any) => {
  try {
    return new URL(c?.url).hostname;
  } catch {
    return "";
  }
};

/**
 * Servers for the next episode, best first: the same server as before (name,
 * quality and languages), then the same server in another quality, then servers
 * in the same languages, then the same main language, then everything else.
 * Website links, which cannot play in the app, are left out.
 */
export function rankChoices<T extends Record<string, any>>(choices: T[], prior: any): T[] {
  const playable = choices.filter((c) => c && c.kind !== "website");
  if (!prior) return playable;
  const lang = languagesKey(prior),
    main = Array.isArray(prior.languages) ? prior.languages[0] : undefined,
    priorHost = host(prior);
  const tier = (c: T) => {
    const sameLang = languagesKey(c) === lang;
    if (c.name === prior.name && sameLang && c.quality === prior.quality) return 0;
    if (c.name === prior.name && sameLang) return 1;
    if (sameLang && c.quality === prior.quality) return 2;
    if (sameLang) return 3;
    if (main && Array.isArray(c.languages) && c.languages[0] === main) return 4;
    return 5;
  };
  return playable
    .map((c, i) => ({ c, i, t: tier(c), h: host(c) === priorHost ? 0 : 1 }))
    .sort((a, b) => a.t - b.t || a.h - b.h || a.i - b.i)
    .map((x) => x.c);
}

/** How many servers autoplay tries before it shows the server list. */
export const MAX_SERVER_ATTEMPTS = 6;
