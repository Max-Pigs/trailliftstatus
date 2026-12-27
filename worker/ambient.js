// Cloudflare Worker: readings from the Powderpigs Ambient Weather station, for station.html, and
// Brain V2's snow stake totals, for snow.html.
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
//   4. For the 30-day and 12-month charts: Storage & Databases -> KV -> create a namespace,
//      e.g. "station-history". The worker -> Settings -> Bindings -> Add -> KV namespace,
//      variable name HISTORY. Then Settings -> Trigger Events -> Add -> Cron Trigger,
//      schedule */5 * * * *. Past days fill in a few at a time; a full year takes about 10 hours.
//   5. Check AMBIENT_WORKER_URL in common.js matches the worker's URL.
//   6. For snow.html: Settings -> Variables and Secrets -> Add, type Text: BRAIN_SNOW_URL, the address of
//      Brain V2's public snow totals. Brain holds the readings; this worker only passes them on.
// To update: open the worker -> Edit code, paste this file over it, Deploy.
//
// Response (cached 5 minutes):
//   { name, updated, temperatureF, feelsLikeF, dewPointF, humidity,
//     windMph, gustMph, windDir, maxGustTodayMph, pressureInHg,
//     rainRateInHr, rainTodayIn, rainEventIn, solarWm2, uv,
//     history: { highF, lowF, pressureChange3h,
//                series: { time, temperatureF, humidity, windMph, gustMph,
//                          pressureInHg, rainTodayIn } } | null,
//     daily: { date, highF, lowF, humidity, windMph, gustMph, pressureInHg, rainIn } | null }
// history covers the last 24 hours. series holds one array per reading, oldest first;
// time is in epoch milliseconds.
// daily has one array per value for each finished day saved so far, oldest first, up to a
// year. Highs, lows, top gust and rain total; the rest are averages. null without KV.
// Any reading the station doesn't have is null. history is null when that call fails;
// the current readings still return.
//
// GET /snow (cached 5 minutes): the snow stake totals from Brain V2, unchanged. If Brain doesn't answer, the
// last totals are sent instead, for up to a day; depthAt says how old the newest reading is.

const CACHE_SECONDS = 300;
const API = "https://rt.ambientweather.net/v1";
// Records are every 5 minutes, so 288 (Ambient's maximum) is the last 24 hours.
const HISTORY_RECORDS = 288;
const HISTORY_MS = 24 * 3600e3;
// Ambient allows one request per second per key.
const RATE_LIMIT_MS = 1100;

const TZ = "America/Los_Angeles";
const DAYS_KEPT = 365;
const DAYS_PER_RUN = 3; // keeps each scheduled run inside the free plan's CPU limit
const DAYS_KEY = "days-v1";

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
    rainRateInHr: num(d.hourlyrainin),
    rainTodayIn: num(d.dailyrainin),
    rainEventIn: num(d.eventrainin),
    solarWm2: num(d.solarradiation),
    uv: num(d.uv),
  };
}

// records: newest first. A station set to record every 30 minutes returns days of them,
// so only the last 24 hours are kept.
export function summarizeHistory(records, now = Date.now()) {
  const recent = records.filter((r) => num(r.dateutc) && now - r.dateutc <= HISTORY_MS)
    .sort((a, b) => a.dateutc - b.dateutc);
  if (!recent.length) return null;
  const temps = recent.map((r) => num(r.tempf)).filter((t) => t != null);
  const latest = recent.at(-1);
  const threeHoursAgo = recent.findLast((r) => latest.dateutc - r.dateutc >= 3 * 3600e3);
  const p0 = num(latest.baromrelin), p3 = num(threeHoursAgo?.baromrelin);
  const column = (key) => recent.map((r) => num(r[key]));
  return {
    highF: temps.length ? Math.max(...temps) : null,
    lowF: temps.length ? Math.min(...temps) : null,
    pressureChange3h: p0 != null && p3 != null ? Math.round((p0 - p3) * 100) / 100 : null,
    series: {
      time: column("dateutc"),
      temperatureF: column("tempf"),
      humidity: column("humidity"),
      windMph: column("windspeedmph"),
      gustMph: column("windgustmph"),
      pressureInHg: column("baromrelin"),
      rainTodayIn: column("dailyrainin"),
    },
  };
}

// ===== Daily history, saved in KV as { "2026-12-25": [high, low, humidity, wind, gust, pressure, rain] } =====
// A day Ambient has no readings for is saved as null, so it isn't asked for again.

const DAILY_COLUMNS = ["highF", "lowF", "humidity", "windMph", "gustMph", "pressureInHg", "rainIn"];

const addDays = (date, n) => new Date(Date.parse(`${date}T00:00:00Z`) + n * 864e5).toISOString().slice(0, 10);
const pacificDate = (t) => new Intl.DateTimeFormat("en-CA", { timeZone: TZ, year: "numeric", month: "2-digit", day: "2-digit" }).format(t);

// Midnight Pacific is 07:00 UTC in summer and 08:00 in winter.
export function dayStart(date) {
  const summer = Date.parse(`${date}T07:00:00Z`);
  return pacificDate(summer) === date ? summer : summer + 3600e3;
}

export function summarizeDay(records, date) {
  const start = dayStart(date), end = dayStart(addDays(date, 1));
  const day = records.filter((r) => r.dateutc >= start && r.dateutc < end);
  if (!day.length) return null;
  const values = (key, rows = day) => rows.map((r) => num(r[key])).filter((v) => v != null);
  const round = (v, digits) => (v == null || !isFinite(v) ? null : Number(v.toFixed(digits)));
  const max = (a) => (a.length ? Math.max(...a) : null);
  const mean = (a) => (a.length ? a.reduce((sum, v) => sum + v, 0) / a.length : null);
  const temps = values("tempf");
  // The first readings after midnight can still carry the previous day's total.
  const rain = values("dailyrainin", day.filter((r) => r.dateutc >= start + 15 * 60e3));
  return [
    round(max(temps), 1), round(temps.length ? Math.min(...temps) : null, 1),
    round(mean(values("humidity")), 0), round(mean(values("windspeedmph")), 1),
    round(max(values("windgustmph")), 1), round(mean(values("baromrelin")), 2), round(max(rain), 2),
  ];
}

// Newest missing days first. A day counts as finished 30 minutes after midnight, because
// readings can take 10 minutes to appear.
export function missingDays(days, now = Date.now()) {
  const today = pacificDate(now - 30 * 60e3);
  return Array.from({ length: DAYS_KEPT }, (_, i) => addDays(today, -1 - i)).filter((date) => !(date in days));
}

function dailyColumns(days) {
  const dates = Object.keys(days).filter((date) => days[date]).sort();
  if (!dates.length) return null;
  return {
    date: dates,
    ...Object.fromEntries(DAILY_COLUMNS.map((name, k) => [name, dates.map((date) => days[date][k])])),
  };
}

async function saveMissingDays(env) {
  const days = (await env.HISTORY.get(DAYS_KEY, "json")) ?? {};
  const missing = missingDays(days).slice(0, DAYS_PER_RUN);
  if (!missing.length) return;
  const keys = keyParams(env);
  const device = await findDevice(env, keys);
  let saved = 0;
  try {
    for (const date of missing) {
      await sleep(RATE_LIMIT_MS);
      const endDate = dayStart(addDays(date, 1));
      const records = await getJson(`${API}/devices/${device.macAddress}?${keys}&endDate=${endDate}&limit=${HISTORY_RECORDS}`);
      days[date] = summarizeDay(records, date);
      saved++;
    }
  } finally {
    // Keep what loaded if a later request failed; the next run picks up the rest.
    if (saved) {
      const kept = Object.keys(days).sort().slice(-DAYS_KEPT);
      await env.HISTORY.put(DAYS_KEY, JSON.stringify(Object.fromEntries(kept.map((date) => [date, days[date]]))));
    }
  }
}

// ===== Requests =====

// The scheduled job and a page load can collide on the rate limit, so wait and retry.
async function getJson(url, retries = 2) {
  const res = await fetch(url);
  if (res.status === 429 && retries > 0) {
    await sleep(RATE_LIMIT_MS);
    return getJson(url, retries - 1);
  }
  if (!res.ok) throw new Error(`Ambient returned ${res.status}`);
  return res.json();
}

const keyParams = (env) =>
  `apiKey=${encodeURIComponent(env.AMBIENT_API_KEY)}&applicationKey=${encodeURIComponent(env.AMBIENT_APPLICATION_KEY)}`;

async function findDevice(env, keys) {
  const devices = await getJson(`${API}/devices?${keys}`);
  const mac = env.AMBIENT_MAC?.trim().toLowerCase();
  const device = mac ? devices.find((d) => d.macAddress?.toLowerCase() === mac) : devices[0];
  if (!device) throw new Error(mac ? `No station with MAC ${mac}` : "No stations on this account");
  return device;
}

const SNOW_KEPT_SECONDS = 86400;
const SNOW_TIMEOUT_MS = 10_000;

async function handleSnow(request, env, ctx) {
  const cache = caches.default;
  const freshKey = new Request(new URL("/snow-v1", request.url).toString());
  const keptKey = new Request(new URL("/snow-kept-v1", request.url).toString());
  const cached = await cache.match(freshKey);
  if (cached) return cached;
  const send = (text, seconds) => new Response(text, {
    headers: { "Content-Type": "application/json", ...CORS, "Cache-Control": `public, max-age=${seconds}` },
  });
  try {
    const url = env.BRAIN_SNOW_URL?.trim();
    if (!url) throw new Error("BRAIN_SNOW_URL is not set");
    const res = await fetch(url, { signal: AbortSignal.timeout(SNOW_TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Brain returned ${res.status}`);
    const text = await res.text();
    if (!("last24In" in JSON.parse(text))) throw new Error("Brain's answer has no snow totals");
    ctx.waitUntil(Promise.all([
      cache.put(freshKey, send(text, CACHE_SECONDS)),
      cache.put(keptKey, send(text, SNOW_KEPT_SECONDS)),
    ]));
    return send(text, CACHE_SECONDS);
  } catch (err) {
    console.error("Snow:", err);
    const kept = await cache.match(keptKey);
    // Kept for a minute only, so pages catch up soon after Brain is back.
    return kept ? send(await kept.text(), 60) : json({ error: "Snow readings aren't available right now." }, 502);
  }
}

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    if (request.method !== "GET") return json({ error: "Method not allowed" }, 405);
    if (new URL(request.url).pathname === "/snow") return handleSnow(request, env, ctx);
    if (!env.AMBIENT_API_KEY || !env.AMBIENT_APPLICATION_KEY) {
      return json({ error: "AMBIENT_API_KEY and AMBIENT_APPLICATION_KEY secrets are not set" }, 500);
    }

    const cache = caches.default;
    const cacheKey = new Request(new URL("/station-v3", request.url).toString());
    const cached = await cache.match(cacheKey);
    if (cached) return cached;

    const keys = keyParams(env);
    let device;
    try {
      device = await findDevice(env, keys);
    } catch (err) {
      return json({ error: String(err.message ?? err) }, 502);
    }

    let history = null;
    try {
      await sleep(RATE_LIMIT_MS);
      const records = await getJson(
        `${API}/devices/${device.macAddress}?${keys}&limit=${HISTORY_RECORDS}`
      );
      history = summarizeHistory(records);
    } catch (err) {
      console.error("Ambient history:", err);
    }

    let daily = null;
    try {
      daily = dailyColumns((await env.HISTORY?.get(DAYS_KEY, "json")) ?? {});
    } catch (err) {
      console.error("Saved history:", err);
    }

    const res = json({ ...normalizeDevice(device), history, daily }, 200, {
      "Cache-Control": `public, max-age=${CACHE_SECONDS}`,
    });
    ctx.waitUntil(cache.put(cacheKey, res.clone()));
    return res;
  },

  async scheduled(event, env, ctx) {
    if (!env.HISTORY) throw new Error("HISTORY KV namespace is not bound");
    await saveMissingDays(env);
  },
};
