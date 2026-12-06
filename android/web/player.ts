// Hands playback to Android's native player and keeps resume points and "Continue Watching" in sync.
const oxa = (window as any).oxa;

function episodeLabel(m: any) {
  if (m?.kind !== "episode") return "";
  const parts = [m.season != null ? `S${m.season}` : "", m.episode != null ? `E${m.episode}` : "", m.title || ""].filter(Boolean);
  return parts.join(" · ");
}

oxa.nativePlay = (result: any) => {
  const m = result.media || {};
  (window as any).OxaNative.play(JSON.stringify({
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
  }));
};

// Called by the native player every few seconds, when it closes, and at the end of a video.
(window as any).__oxaPlayback = async (event: any) => {
  try {
    await oxa.command("progress", { id: event.id, seconds: event.seconds, duration: event.duration, ended: event.ended === true });
  } catch {}
  // A report replayed after Android restarted the app has no player session to continue from.
  if (event.ended && !event.replayed) {
    try {
      // Follows the "Play next episode automatically" setting.
      const next = await oxa.command("next", { auto: true });
      if (next?.url) oxa.nativePlay(next);
    } catch {}
  }
};
