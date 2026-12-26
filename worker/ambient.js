// Cloudflare Worker: current readings from the Powderpigs Ambient Weather station, for station.html.
//
// Ambient's API needs two keys in the URL, which can't go in a public page, so this
// worker calls it server-side and returns a small JSON the page can read.
//
// Setup:
//   1. ambientweather.net -> sign in -> Account -> API Keys. Create an API Key, and
//      (lower on the same page) an Application Key.
//   2. Cloudflare dashboard -> Workers & Pages -> Create -> Worker, name it "ambient".
//      Paste this file. Deploy.
//   3. The worker -> Settings -> Variables and Secrets -> Add two, type Secret:
//      AMBIENT_API_KEY and AMBIENT_APPLICATION_KEY.
//      Optional, plain text: AMBIENT_MAC, the station's MAC address, if the account
//      has more than one station (otherwise the first station is used).
//   4. Check AMBIENT_WORKER_URL in common.js matches the worker's URL.
// To update: open the worker -> Edit code, paste this file over it, Deploy.
//
// Response (cached 5 minutes):
//   { name, location, updated, temperatureF, feelsLikeF, dewPointF, humidity,
//     windMph, gustMph, windDir, maxGustTodayMph, pressureInHg,
//     rainHourIn, rainTodayIn, rainEventIn, solarWm2, uv,
//     history: { highF, lowF, pressureChange3h } | null }
// Any reading the station doesn't have is null. history is null when that call fails;
// the current readings still return.

const CACHE_SECONDS = 300;
const API = "https://rt.ambientweather.net/v1";
// Records are every 5 minutes, so 288 is the last 24 hours.
const HISTORY_RECORDS = 288;
// Ambient allows one request per second per key.
const RATE_LIMIT_MS = 1100;

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, OPTIONS",
};

const json = (body, status = 200, extra = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...CORS, ...extra },
  });

const num = (x) => (typeof x === "number" && isFinite(x) ? x : null);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export function normalizeDevice(device) {
  const d = device.lastData ?? {};
  return {
    name: device.info?.name?.trim() || null,
    location: device.info?.location?.trim() || device.info?.coords?.location?.trim() || null,
    updated: num(d.dateutc) ? new Date(d.dateutc).toISOString() : null,
    temperatureF: num(d.tempf),
    feelsLikeF: num(d.feelsLike),
    dewPointF: num(d.dewPoint),
    humidity: num(d.humidity),
    windMph: num(d.windspeedmph),
    gustMph: num(d.windgustmph),
    windDir: num(d.winddir),
    maxGustTodayMph: num(d.maxdailygust),
    pressureInHg: num(d.baromrelin),
    rainHourIn: num(d.hourlyrainin),
    rainTodayIn: num(d.dailyrainin),
    rainEventIn: num(d.eventrainin),
    solarWm2: num(d.solarradiation),
    uv: num(d.uv),
  };
}

// records: newest first, every 5 minutes.
export function summarizeHistory(records) {
  const temps = records.map((r) => num(r.tempf)).filter((t) => t != null);
  const now = records[0];
  const threeHoursAgo = records.find((r) => now.dateutc - r.dateutc >= 3 * 3600e3);
  const p0 = num(now?.baromrelin), p3 = num(threeHoursAgo?.baromrelin);
  return {
    highF: temps.length ? Math.max(...temps) : null,
    lowF: temps.length ? Math.min(...temps) : null,
    pressureChange3h: p0 != null && p3 != null ? Math.round((p0 - p3) * 100) / 100 : null,
  };
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Ambient returned ${res.status}`);
  return res.json();
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    if (!env.AMBIENT_API_KEY || !env.AMBIENT_APPLICATION_KEY) {
      return json({ error: "AMBIENT_API_KEY and AMBIENT_APPLICATION_KEY secrets are not set" }, 500);
    }

    const cache = caches.default;
    const cacheKey = new Request(new URL("/station-v1", request.url).toString());
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    const keys = `apiKey=${encodeURIComponent(env.AMBIENT_API_KEY)}` +
      `&applicationKey=${encodeURIComponent(env.AMBIENT_APPLICATION_KEY)}`;

    let devices;
    try {
      devices = await getJson(`${API}/devices?${keys}`);
    } catch (err) {
      return json({ error: String(err.message ?? err) }, 502);
    }
    const mac = env.AMBIENT_MAC?.trim().toLowerCase();
    const device = mac ? devices.find((d) => d.macAddress?.toLowerCase() === mac) : devices[0];
    if (!device) return json({ error: mac ? `No station with MAC ${mac}` : "No stations on this account" }, 502);

    let history = null;
    try {
      await sleep(RATE_LIMIT_MS);
      const records = await getJson(
        `${API}/devices/${device.macAddress}?${keys}&limit=${HISTORY_RECORDS}`
      );
      if (records.length) history = summarizeHistory(records);
    } catch (err) {
      console.error("Ambient history:", err);
    }

    const res = json({ ...normalizeDevice(device), history }, 200, {
      "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },
};
