// Returns the subtitles of a YouTube video as a list of cues: { lang, kind, cues: [{ t, d, text }] }
// GET /functions/v1/youtube-captions?v=VIDEO_ID&lang=en
import "jsr:@supabase/functions-js/edge-runtime.d.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};
const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, "Content-Type": "application/json", "Cache-Control": status === 200 ? "public, max-age=86400" : "no-store" },
  });

type Track = { baseUrl: string; languageCode: string; kind?: string; name?: unknown };

const UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

async function tracksFromPlayerApi(v: string): Promise<Track[]> {
  // The Android client usually returns caption links that work without extra tokens
  const r = await fetch("https://www.youtube.com/youtubei/v1/player?prettyPrint=false", {
    method: "POST",
    headers: { "Content-Type": "application/json", "User-Agent": "com.google.android.youtube/20.10.38 (Linux; U; Android 14) gzip" },
    body: JSON.stringify({
      videoId: v,
      context: { client: { clientName: "ANDROID", clientVersion: "20.10.38", androidSdkVersion: 34, hl: "en", gl: "US" } },
    }),
  });
  if (!r.ok) return [];
  const j = await r.json();
  return j?.captions?.playerCaptionsTracklistRenderer?.captionTracks ?? [];
}

async function tracksFromWatchPage(v: string): Promise<Track[]> {
  const r = await fetch(`https://www.youtube.com/watch?v=${v}&hl=en`, {
    headers: { "User-Agent": UA, "Accept-Language": "en-US,en;q=0.9", Cookie: "CONSENT=YES+1" },
  });
  if (!r.ok) return [];
  const html = await r.text();
  const m = html.match(/"captionTracks":(\[.*?\])/);
  if (!m) return [];
  try { return JSON.parse(m[1]); } catch { return []; }
}

function pick(tracks: Track[], lang: string): Track | undefined {
  const by = (f: (t: Track) => boolean) => tracks.find(f);
  return by((t) => t.languageCode === lang && t.kind !== "asr") ??
    by((t) => t.languageCode.startsWith(lang) && t.kind !== "asr") ??
    by((t) => t.languageCode.startsWith(lang)) ??
    tracks[0];
}

const decode = (s: string) =>
  s.replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n));

async function cuesFor(track: Track) {
  const url = new URL(track.baseUrl.startsWith("http") ? track.baseUrl : "https://www.youtube.com" + track.baseUrl);
  url.searchParams.set("fmt", "json3");
  const r = await fetch(url, { headers: { "User-Agent": UA } });
  const body = await r.text();
  if (!r.ok || !body) return [];
  const cues: { t: number; d: number; text: string }[] = [];
  if (body.trimStart().startsWith("{")) {
    const j = JSON.parse(body);
    for (const e of j.events ?? []) {
      if (!e.segs) continue;
      const text = e.segs.map((s: { utf8?: string }) => s.utf8 ?? "").join("").replace(/\s+/g, " ").trim();
      if (text) cues.push({ t: (e.tStartMs ?? 0) / 1000, d: (e.dDurationMs ?? 0) / 1000, text });
    }
  } else {
    // XML fallback: <text start="1.2" dur="3.4">...</text>
    for (const m of body.matchAll(/<text start="([\d.]+)"(?: dur="([\d.]+)")?[^>]*>([\s\S]*?)<\/text>/g)) {
      const text = decode(decode(m[3])).replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim();
      if (text) cues.push({ t: +m[1], d: +(m[2] ?? 0), text });
    }
  }
  return cues;
}

Deno.serve(async (req) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  const u = new URL(req.url);
  const v = u.searchParams.get("v") ?? "";
  const lang = (u.searchParams.get("lang") ?? "en").slice(0, 10);
  if (!/^[\w-]{11}$/.test(v)) return json({ error: "bad video id" }, 400);
  try {
    let tracks = await tracksFromPlayerApi(v).catch(() => []);
    let cues: { t: number; d: number; text: string }[] = [];
    let track = pick(tracks, lang);
    if (track) cues = await cuesFor(track).catch(() => []);
    if (!cues.length) {
      tracks = await tracksFromWatchPage(v).catch(() => []);
      track = pick(tracks, lang);
      if (track) cues = await cuesFor(track).catch(() => []);
    }
    if (!track) return json({ error: "no subtitles", cues: [] }, 404);
    if (!cues.length) return json({ error: "could not read subtitles", cues: [] }, 502);
    return json({ lang: track.languageCode, kind: track.kind === "asr" ? "auto" : "manual", cues });
  } catch (e) {
    return json({ error: String(e) }, 500);
  }
});
