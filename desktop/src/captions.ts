// Turns SRT subtitles into WebVTT. No Node APIs here, so the Android apps use the same conversion.
export const toVTT = (raw: string) =>
  raw.trimStart().startsWith("WEBVTT")
    ? raw
    : "WEBVTT\n\n" +
      raw.replace(/^\uFEFF/, "").replace(/(\d\d:\d\d:\d\d),(\d{3})/g, "$1.$2");
