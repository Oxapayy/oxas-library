// Hands playback to Android's native player and keeps resume points and "Continue Watching" in sync.
// The player asks for the next episode (__oxaNext) and for another server after a media error
// (__oxaPlaybackFailed); both answers reach the running player in place. Each question carries a
// token that goes back with the answer, so Android drops answers for a player that is gone or asked again.
const oxa = (window as any).oxa;
const native = () => (window as any).OxaNative;

function episodeLabel(m: any) {
  if (m?.kind !== "episode") return "";
  const parts = [m.season != null ? `S${m.season}` : "", m.episode != null ? `E${m.episode}` : "", m.title || ""].filter(Boolean);
  return parts.join(" · ");
}

const seconds = (v: any) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

/** `request` is the token of the player's question this answers; empty for a title opened in the library. */
function nativePlay(result: any, request = "") {
  const m = result.media || {};
  const markers = result.markers || {};
  native().play(JSON.stringify({
    id: m.id,
    url: result.url,
    format: result.format || "",
    headers: result.headers || {},
    // A source on the internet keeps the player off local network addresses.
    publicOnly: result.publicOnly !== false,
    captionText: result.captionText || "",
    resume: result.resume || 0,
    title: m.seriesTitle || m.title || "",
    subtitle: episodeLabel(m),
    // Raw times; the player fits them to the actual video length (applyMarkers).
    introStart: seconds(markers.introStart),
    introEnd: seconds(markers.introEnd),
    creditsStart: seconds(markers.creditsStart) ?? seconds(m.creditsStart),
    markersLength: seconds(markers.creditsStart) != null ? seconds(markers.length) : undefined,
    episode: m.kind === "episode",
    autoplay: result.autoplay === true,
    alternatives: Math.max(0, Number(result.alternatives) || 0),
    // Named in "Trying another server…".
    server: typeof result.server?.name === "string" ? result.server.name : "",
    request,
  }));
}
oxa.nativePlay = (result: any) => nativePlay(result);

/** Opens the Sources sheet for an episode in the library, as a click on its Play button would. */
function chooseServer(id: string) {
  const button = document.createElement("button");
  button.hidden = true;
  button.dataset.action = "play";
  button.dataset.args = JSON.stringify({ id });
  document.body.append(button);
  button.click();
  button.remove();
}

const failure = (error: any, fallback: string) => String(error?.message || fallback).slice(0, 280);

// Called by the native player every few seconds, when it closes, and at the end of a video.
// The player itself asks for the next episode (__oxaNext), so an ended report only saves progress.
(window as any).__oxaPlayback = async (event: any) => {
  try {
    await oxa.command("progress", { id: event.id, seconds: event.seconds, duration: event.duration, ended: event.ended === true });
  } catch {}
};

// The player reached the credits countdown, Play Now or the end of an episode with autoplay on.
// The next episode starts on the same server when it still plays, else on the closest match.
(window as any).__oxaNext = async (_id: string, request: string) => {
  const message = (text: string) => native().playerMessage(text, true, String(request ?? ""));
  try {
    const next = await oxa.command("next", { auto: true });
    // Playback moved on while the next episode loaded (another title started); nothing to show.
    if (next?.superseded) return;
    if (next?.url) return nativePlay(next, String(request ?? ""));
    if (next?.choices) {
      if (message("Choose a server for the next episode.") && next.media?.id) chooseServer(next.media.id);
      return;
    }
    message("That was the last available episode.");
  } catch (error: any) {
    message(failure(error, "The next episode couldn’t load. Choose it in the library."));
  }
};

// The video failed after it started to load: try the next server for the same episode at the same position.
(window as any).__oxaPlaybackFailed = async (_id: string, at: number, request: string) => {
  const message = (text: string) => native().playerMessage(text, false, String(request ?? ""));
  try {
    const other = await oxa.command("alternate", { seconds: seconds(at) ?? 0 });
    if (other?.superseded) return;
    if (other?.url) return nativePlay(other, String(request ?? ""));
    message("No other server could play this video. Press Back and choose another server.");
  } catch (error: any) {
    message(failure(error, "No other server could play this video. Press Back and choose another server."));
  }
};
