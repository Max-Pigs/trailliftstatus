// Cloudflare Worker: readings from the Powderpigs Ambient Weather station, for station.html, and
// snow stake readings, for snow.html and snow-log.html.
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
//   6. For the snow pages (needs step 4), add secrets the same way:
//      SNOW_PIN, 6 or more characters: what staff type to save a reading on snow-log.html.
//      ANTHROPIC_API_KEY, optional: turns on the camera reader. Without it, only staff readings count.
//      OWNER_PIN, 8 or more characters: opens snow-settings.html, where the owner sets who gets emails, when
//      the clearing reminder goes out, and the month's camera budget. Different from SNOW_PIN, which all
//      staff know.
//      SENDGRID_API_KEY, optional: turns on the emails. Use the SendGrid account Brain V2 uses (powderpigs.com
//      is verified there), but give this worker its own key, with Mail Send access only.
//      SNOW_MODEL, optional plain text: the Claude model that reads the photo.
//   7. To manage the stake from Brain V2, add the secret BRAIN_KEY: 32 or more random characters, the same as in
//      Brain's hub on Render. Optional plain text SNOW_LOG_URL and SNOW_SETTINGS_URL: Brain's pages, for the
//      links in the emails (otherwise they go to snow-log.html and snow-settings.html).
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
// GET /snow (cached 5 minutes): see summarizeSnow.
// POST /snow { pin, depthIn, cleared } saves a staff reading; { pin, remove: time } deletes one.
// Both return the same summary as GET. { pin } alone checks the PIN.
// POST /snow/settings { pin, save: { people, remindHour, remindDays, budgetUsd } } saves the owner's settings;
// { pin } alone reads them; { pin, test: true } emails everyone on the saved list. budgetUsd is for this month only.
// Returns { people: [{ email, reminder, budget }], remindHour, remindDays, month, spentUsd, budgetUsd, emailOn }.
// Brain V2's hub sends "Authorization: Bearer <BRAIN_KEY>" to either POST in place of a pin. Brain decides who may do what.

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
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type",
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

// ===== Snow stake =====
// Staff readings are the official numbers. The camera fills in between them.
// Each staff reading is its own KV key, so two saves (or a save and the scheduled job) can't
// overwrite each other; its values sit in the key's metadata, so one list call reads them all.
// Camera readings share one key that only the scheduled job writes.

const STAFF_PREFIX = "snow-staff:";
const CAMERA_KEY = "snow-camera-v1";
const HOUR = 3600e3;
const MAX_DEPTH_IN = 60; // staff can measure past the 15" ruler with a probe

const CAMERA_PHOTO = "https://webcam.io/webcams/zoZy2P/latest.jpg"; // redirects to the newest photo
const RULER_TOP_IN = 15;
// How far the lens sits above the board, in ruler inches. The ruler shows a mound's true depth only at this
// height. Lower down, a mound is at least as deep as it looks. Above it, a mound looks deeper than it is, so all
// we know is "at least this". Snow that visibly meets the ruler is read all the way up, whatever this says.
// The photo's perspective puts the lens at about 11; 10 is the cautious choice. Measure it to correct this.
const LENS_HEIGHT_IN = 10;
// The same view in daylight with the board bare, with each inch marked. At night the camera is infrared
// and the ruler's marks vanish, so Claude compares heights with this. Remake it if the camera moves.
const REFERENCE_PHOTO = "https://max-pigs.github.io/trailliftstatus/assets/stake-reference.jpg";
// Each read is one paid Claude call. Reads are hourly, day and night, when the Weather Service expects
// snow, else at these hours.
const DAILY_HOURS = [7, 15]; // Pacific, plus the clearing reminder's hour
const BURIED_WAIT_HOURS = 3;
const SNOW_LIKELY_IN = 0.5; // inches expected over the next 6 hours or so
const FORECAST_URL = "https://api.weather.gov/gridpoints/SEW/152,54"; // the pass; same grid as nws.js
const CAMERA_MONTHS = [10, 11, 12, 1, 2, 3, 4];
const SNOW_TEMP_F = 36; // no reads when it's warmer than this
// Reads stop for the month when another could go over the budget. Prices are dollars per million
// tokens for the default model: update them if SNOW_MODEL names a more expensive one.
const MONTHLY_BUDGET_USD = 20; // snow-settings.html can change it for one month
const PRICE_IN = 4, PRICE_OUT = 20;
const MAX_REPLY_TOKENS = 2000;
const MAX_READ_USD = 0.06; // a read with the longest reply
const SETTINGS_PAGE = "https://max-pigs.github.io/trailliftstatus/snow-settings.html";
const LOG_PAGE = "https://max-pigs.github.io/trailliftstatus/snow-log.html";
const logPage = (env) => env.SNOW_LOG_URL?.trim() || LOG_PAGE;
const settingsPage = (env) => env.SNOW_SETTINGS_URL?.trim() || SETTINGS_PAGE;
const MAX_BUDGET_USD = 100;
const EMAIL_FROM = { email: "noreply@powderpigs.com", name: "Powderpigs snow stake" };
const DEFAULT_SNOW_MODEL = "claude-opus-5-6";

// The season is named for the year it ends and starts September 1.
export function seasonStart(now) {
  const [year, month] = pacificDate(now).split("-").map(Number);
  return dayStart(`${month >= 9 ? year : year - 1}-09-01`);
}

const LONG_GAP_MS = 36 * HOUR; // staff readings further apart than this lean on the camera
const RESET_DROP_IN = 1; // a drop this big means the board was cleared or the snow melted
const SAME_READING_MS = 10 * 60e3; // a second save this soon corrects the first

// New snow across points [{ t, depthIn }], starting from startIn at startTime. Only rises above the
// deepest point count, so a reading that wobbles by half an inch doesn't add up.
function rises(startIn, startTime, points, source) {
  const out = [];
  let peak = startIn, from = startTime;
  for (const p of points) {
    if (p.depthIn > peak) {
      out.push({ from, to: p.t, amount: p.depthIn - peak, source });
      peak = p.depthIn;
    } else if (peak - p.depthIn >= RESET_DROP_IN) peak = p.depthIn;
    from = p.t;
  }
  return out;
}

// staff: [{ t, depthIn, cleared }]; camera: [{ t, depthIn }]; both oldest first.
// Returns new snow as [{ from, to, amount, source }].
export function newSnow(staff, camera) {
  const readings = staff.filter((r, i) => !(staff[i + 1]?.t - r.t < SAME_READING_MS));
  const between = (a, b) => camera.filter((c) => c.t > a && c.t < b);
  const left = (r) => (r.cleared ? 0 : r.depthIn);
  const out = [];
  // Before the first staff reading, the first camera reading is the starting point.
  const early = between(-Infinity, readings[0]?.t ?? Infinity);
  if (early.length) out.push(...rises(early[0].depthIn, early[0].t, [...early.slice(1), ...readings.slice(0, 1)], "camera"));
  readings.forEach((r, i) => {
    const next = readings[i + 1];
    if (!next) out.push(...rises(left(r), r.t, between(r.t, Infinity), "camera"));
    else if (next.t - r.t <= LONG_GAP_MS) out.push(...rises(left(r), r.t, [next], "staff"));
    else {
      const seen = between(r.t, next.t);
      out.push(...rises(left(r), r.t, [...seen, next], seen.length ? "camera" : "staff"));
    }
  });
  return out;
}

const toHalf = (v) => Math.round(v * 2) / 2;

// atLeast: snow is mounded over the ruler, so depthIn is a minimum.
// { depthIn, depthAt, atLeast, depthSource: "staff" | "camera", since: { at, cleared, newIn },
//   last24In, last48In, last7dIn, seasonIn, seasonFrom,
//   daily: { date, newIn, camera }, camera: { on, at, status }, staff: [{ t, depthIn, cleared }] }
// Times are epoch milliseconds; amounts are inches, to the nearest half. The last24/48/7d totals are
// null when the newest reading is over 26 hours old. since is new snow after the last staff reading;
// newIn is null when the camera hasn't read since. staff: the 14 newest, newest first.
export function summarizeSnow(staff, camera, now, { on = false, last = null } = {}) {
  const start = seasonStart(now);
  staff = staff.filter((r) => r.t >= start).sort((a, b) => a.t - b.t);
  camera = camera.filter((r) => r.t >= start).sort((a, b) => a.t - b.t);
  const lastStaff = staff.at(-1), lastCamera = camera.at(-1);
  const fromCamera = Boolean(lastCamera) && !(lastStaff?.t >= lastCamera.t);
  const latest = fromCamera ? lastCamera : lastStaff;
  const snow = newSnow(staff, camera);

  // Snow measured across a window's edge is shared out by time.
  const recent = Boolean(latest) && now - latest.t <= 26 * HOUR;
  const within = (hours) => recent
    ? toHalf(snow.reduce((sum, s) => sum + s.amount * Math.min(1, Math.max(0, s.to - (now - hours * HOUR)) / Math.max(1, s.to - s.from)), 0))
    : null;

  const days = {};
  for (const s of snow) {
    const day = (days[pacificDate(s.to)] ??= { newIn: 0, camera: false });
    day.newIn += s.amount;
    if (s.source === "camera") day.camera = true;
  }
  // A day someone measured with nothing new is a real zero.
  for (const r of [...staff, ...camera]) days[pacificDate(r.t)] ??= { newIn: 0, camera: false };
  const dates = Object.keys(days).sort();
  const first = Math.min(staff[0]?.t ?? Infinity, camera[0]?.t ?? Infinity);

  return {
    depthIn: latest ? (latest.cleared ? 0 : latest.depthIn) : null,
    depthAt: latest?.t ?? null,
    atLeast: Boolean(latest?.atLeast),
    depthSource: latest ? (fromCamera ? "camera" : "staff") : null,
    since: lastStaff ? {
      at: lastStaff.t, cleared: lastStaff.cleared,
      newIn: fromCamera ? toHalf(snow.filter((s) => s.to > lastStaff.t).reduce((sum, s) => sum + s.amount, 0)) : null,
    } : null,
    last24In: within(24), last48In: within(48), last7dIn: within(168),
    seasonIn: latest ? toHalf(snow.reduce((sum, s) => sum + s.amount, 0)) : null,
    seasonFrom: latest ? first : null,
    daily: { date: dates, newIn: dates.map((d) => toHalf(days[d].newIn)), camera: dates.map((d) => days[d].camera) },
    camera: { on, at: last?.t ?? null, status: last?.status ?? null },
    staff: staff.slice(-14).reverse(),
  };
}

async function readStaff(env) {
  const out = [];
  let cursor;
  do {
    const page = await env.HISTORY.list({ prefix: STAFF_PREFIX, cursor });
    for (const { name, metadata } of page.keys) {
      if (metadata) out.push({ t: Number(name.slice(STAFF_PREFIX.length)), depthIn: metadata.depthIn, cleared: metadata.cleared });
    }
    cursor = page.list_complete ? null : page.cursor;
  } while (cursor);
  return out;
}

const readCamera = async (env) => (await env.HISTORY.get(CAMERA_KEY, "json")) ?? { readings: [], last: null };

// change adjusts the staff list for a save KV may not show yet.
async function snowSummary(env, now, change = (staff) => staff) {
  const [staff, camera] = await Promise.all([readStaff(env), readCamera(env)]);
  return summarizeSnow(change(staff), camera.readings, now, { on: Boolean(env.ANTHROPIC_API_KEY), last: camera.last });
}

function sameSecret(a, b) {
  if (typeof a !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < b.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

const MAX_PIN_TRIES = 8; // per address, then a 15 minute wait
const noStore = { "Cache-Control": "no-store" };

async function saveSnow(request, env, ctx, cacheKey) {
  const body = (await request.json().catch(() => null)) ?? {};
  const refused = await refuse(request, env, "SNOW_PIN", body.pin, 6);
  if (refused) return refused;

  const now = Date.now();
  let change;
  if (body.remove != null) {
    const t = Number(body.remove);
    if (!Number.isInteger(t)) return json({ error: "Unknown reading" }, 400);
    await env.HISTORY.delete(STAFF_PREFIX + t);
    change = (staff) => staff.filter((r) => r.t !== t);
  } else if (body.depthIn != null) {
    const depthIn = num(body.depthIn);
    if (depthIn == null || depthIn < 0 || depthIn > MAX_DEPTH_IN) return json({ error: `Depth must be 0 to ${MAX_DEPTH_IN} inches` }, 400);
    const reading = { depthIn: toHalf(depthIn), cleared: body.cleared === true };
    await env.HISTORY.put(STAFF_PREFIX + now, "", { metadata: reading });
    change = (staff) => [...staff.filter((r) => r.t !== now), { t: now, ...reading }];
  }
  const summary = await snowSummary(env, now, change);
  if (change) ctx.waitUntil(caches.default.put(cacheKey, json(summary, 200, { "Cache-Control": `public, max-age=${CACHE_SECONDS}` })));
  return json(summary, 200, noStore);
}

const MIN_BRAIN_KEY = 32;

// Lets Brain in with its key, and anyone else with a PIN. Returns an error response, or null to go ahead.
async function refuse(request, env, name, pin, minLength) {
  const auth = request.headers.get("Authorization");
  if (auth == null) return refusePin(request, env, name, pin, minLength);
  const key = env.BRAIN_KEY?.trim() ?? "";
  if (key.length < MIN_BRAIN_KEY) return json({ error: `BRAIN_KEY is not set, or is shorter than ${MIN_BRAIN_KEY} characters` }, 500);
  return sameSecret(auth, `Bearer ${key}`) ? null : json({ error: "That key isn't right." }, 401);
}

// Checks a PIN, with a limit on wrong tries. Returns an error response, or null when the PIN is right.
async function refusePin(request, env, name, given, minLength) {
  const pin = env[name]?.trim();
  if (!pin || pin.length < minLength) return json({ error: `${name} is not set, or is shorter than ${minLength} characters` }, 500);
  const triesKey = `snow-pin-tries:${request.headers.get("CF-Connecting-IP") ?? "unknown"}`;
  const tries = Number(await env.HISTORY.get(triesKey)) || 0;
  if (tries >= MAX_PIN_TRIES) return json({ error: "Too many wrong PINs. Try again in 15 minutes." }, 429);
  if (sameSecret(given?.trim?.(), pin)) return null;
  await env.HISTORY.put(triesKey, String(tries + 1), { expirationTtl: 900 });
  return json({ error: "That PIN isn't right." }, 403);
}

const SETTINGS_KEY = "snow-settings-v1";
const MAX_PEOPLE = 20;
// remindDays: 0 is Sunday. people: who gets the clearing reminder, and who hears when the budget runs out.
const DEFAULT_SETTINGS = { people: [], remindHour: 21, remindDays: [0, 1, 2, 3, 4, 5, 6] };
const readSettings = async (env) => ({ ...DEFAULT_SETTINGS, ...(await env.HISTORY.get(SETTINGS_KEY, "json")) });

// Returns { settings } or { error }.
export function checkSettings({ people, remindHour, remindDays } = {}) {
  if (!Array.isArray(people) || people.length > MAX_PEOPLE) return { error: `Up to ${MAX_PEOPLE} people can be on the list` };
  const list = [];
  for (const p of people) {
    const email = typeof p?.email === "string" ? p.email.trim() : "";
    if (email.length > 254 || !/^[^\s@,;<>"]+@[^\s@,;<>"]+\.[^\s@,;<>"]+$/.test(email)) return { error: `"${email.slice(0, 60)}" isn't an email address` };
    if (list.some((q) => q.email.toLowerCase() === email.toLowerCase())) return { error: `${email} is on the list twice` };
    list.push({ email, reminder: p.reminder === true, budget: p.budget === true });
  }
  if (!Number.isInteger(remindHour) || remindHour < 12 || remindHour > 23) return { error: "Pick a reminder time from noon to 11 PM" };
  if (!Array.isArray(remindDays) || !remindDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) return { error: "Unknown reminder day" };
  return { settings: { people: list, remindHour, remindDays: [...new Set(remindDays)].sort() } };
}

// One email, sent separately to each person so nobody sees the others' addresses. Returns whether it went out.
async function sendEmail(env, people, subject, text) {
  if (!env.SENDGRID_API_KEY || !people.length) return false;
  const res = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: { Authorization: `Bearer ${env.SENDGRID_API_KEY.trim()}`, "Content-Type": "application/json" },
    body: JSON.stringify({
      personalizations: people.map(({ email }) => ({ to: [{ email }] })),
      from: EMAIL_FROM,
      subject,
      content: [{ type: "text/plain", value: text }],
    }),
  });
  if (!res.ok) console.error("Snow email:", res.status, (await res.text()).slice(0, 200));
  return res.ok;
}

async function handleSettings(request, env) {
  if (!env.HISTORY) return json({ error: "HISTORY KV namespace is not bound" }, 500);
  const body = (await request.json().catch(() => null)) ?? {};
  const refused = await refuse(request, env, "OWNER_PIN", body.pin, 8);
  if (refused) return refused;
  const now = Date.now();
  let [settings, budgetUsd] = await Promise.all([readSettings(env), monthBudget(env, now)]);
  if (body.save) {
    const checked = checkSettings(body.save);
    if (checked.error) return json({ error: checked.error }, 400);
    const wanted = num(body.save.budgetUsd);
    if (wanted == null || wanted < 1 || wanted > MAX_BUDGET_USD) return json({ error: `The budget must be $1 to $${MAX_BUDGET_USD}` }, 400);
    settings = checked.settings;
    await env.HISTORY.put(SETTINGS_KEY, JSON.stringify(settings));
    if (wanted !== budgetUsd) await env.HISTORY.put(budgetKey(now), String(wanted), { expirationTtl: 62 * 86400 });
    budgetUsd = wanted;
  }
  if (body.test) {
    if (!env.SENDGRID_API_KEY) return json({ error: "Emails are off: the worker has no SENDGRID_API_KEY." }, 400);
    if (!settings.people.length) return json({ error: "There's nobody on the saved list." }, 400);
    const sent = await sendEmail(env, settings.people, "Snow stake: test email",
      `This is a test. You're on the snow stake's email list. Stake readings are saved here: ${logPage(env)}`);
    if (!sent) return json({ error: "SendGrid refused the test email. The reason is in the worker's logs." }, 502);
  }
  const { spend } = await readCamera(env);
  return json({
    ...settings, month: pacificDate(now).slice(0, 7), spentUsd: spentUsd(spend, now), budgetUsd,
    emailOn: Boolean(env.SENDGRID_API_KEY),
  }, 200, noStore);
}

async function handleSnow(request, env, ctx) {
  if (!env.HISTORY) return json({ error: "HISTORY KV namespace is not bound" }, 500);
  const cacheKey = new Request(new URL("/snow-v1", request.url).toString());
  if (request.method === "POST") return saveSnow(request, env, ctx, cacheKey);
  const cached = await caches.default.match(cacheKey);
  if (cached) return cached;
  const res = json(await snowSummary(env, Date.now()), 200, { "Cache-Control": `public, max-age=${CACHE_SECONDS}` });
  ctx.waitUntil(caches.default.put(cacheKey, res.clone()));
  return res;
}

// ===== Snow stake camera: Claude reads the ruler in the newest photo =====

const pacificHour = (t) => Number(new Intl.DateTimeFormat("en-US", { timeZone: TZ, hour: "numeric", hourCycle: "h23" }).format(t));

// tempF null (station offline) counts as cold, so a storm that takes out the station is still read.
export function cameraDue(now, tempF, snowLikely, hours = DAILY_HOURS) {
  return CAMERA_MONTHS.includes(Number(pacificDate(now).slice(5, 7)))
    && (snowLikely || hours.includes(pacificHour(now)))
    && (tempF == null || tempF <= SNOW_TEMP_F);
}

// grid: the Weather Service's forecast, with snowfall in mm per block of hours ("2026-12-26T18:00:00+00:00/PT6H").
// Adds up every block that touches the next 6 hours.
export function expectedSnowIn(grid, now) {
  let mm = 0;
  for (const { validTime, value } of grid?.properties?.snowfallAmount?.values ?? []) {
    const [start, length] = validTime.split("/");
    const [, days, hours] = /^P(?:(\d+)D)?(?:T(\d+)H)?/.exec(length) ?? [];
    const from = Date.parse(start), to = from + ((Number(days) || 0) * 24 + (Number(hours) || 0)) * HOUR;
    if (from < now + 6 * HOUR && to > now) mm += num(value) ?? 0;
  }
  return mm / 25.4;
}

// Dollars spent this month (Pacific). spend: { month, usd }.
export const spentUsd = (spend, now) => (spend?.month === pacificDate(now).slice(0, 7) ? spend.usd : 0);
export const overBudget = (spend, now, budgetUsd) => spentUsd(spend, now) + MAX_READ_USD > budgetUsd;

const budgetKey = (now) => `snow-budget:${pacificDate(now).slice(0, 7)}`;
const monthBudget = async (env, now) => Number(await env.HISTORY.get(budgetKey(now))) || MONTHLY_BUDGET_USD;

// Tells the owner once per budget. Returns whether the message went out.
async function alertBudget(env, now, budgetUsd) {
  const month = new Intl.DateTimeFormat("en-US", { timeZone: TZ, month: "long", year: "numeric" }).format(now);
  const { people } = await readSettings(env);
  return sendEmail(env, people.filter((p) => p.budget), `Snow camera reached its $${budgetUsd} budget for ${month}`,
    `The snow stake camera has used its $${budgetUsd} budget for ${month}, so it has stopped reading the stake. Staff readings still work. To keep the camera reading this month, raise the budget here: ${settingsPage(env)}`);
}

// Once snow hides the ruler, it usually stays hidden until someone clears the board, so wait a while
// before paying to look again, unless staff have saved a reading since.
export function stillBuried(last, lastStaff, now) {
  return last?.status === "blocked"
    && now - last.t < BURIED_WAIT_HOURS * HOUR && !(lastStaff?.t > last.t);
}

const STAKE_PROMPT = `Both photos come from one fixed webcam looking across a white snow board at a painted sign whose right edge is a vertical ruler. The first is a reference, taken in daylight with the board bare. Yellow lines and labels were added to it to show the height of each inch in the picture. The second is the current photo. The camera doesn't move, so the same height in the picture means the same mark in both. Night photos are infrared: the ruler looks like a blank pale strip with no marks, which is fine.

For the current photo, set status to:
- "clear" if you can see where the snow surface, or the bare board, actually meets the ruler, and the snow is fairly even across the board. Give depth_in: the height where the top of the snow meets the ruler (the middle of the ruler's width if the line slopes). A bare board is 0.
- "mounded" if snow nearer the camera hides the foot of the ruler, so you can't see where the snow meets it. Give top_in: the inch mark level with the highest point of the snow's top edge anywhere on the board. Use 15 if it's level with or above the top mark.
- "uneven" if you can see the snow or bare board meet the ruler, but there's a pile elsewhere on the board that is several inches deeper. That is usually left over from clearing or sliding, so neither height is the snowfall. A small drift or lump doesn't count.
- "blocked" if snow fills the view and the ruler can't be seen.
- "dark" if it's too dark, blurred or washed out to tell.

Both numbers are to the nearest half inch, and null when not asked for. A missed reading is fine, but a wrong one goes on the public snow report, so if you're unsure, use "dark".`;

const STAKE_SCHEMA = {
  type: "object",
  properties: {
    status: { type: "string", enum: ["clear", "mounded", "uneven", "blocked", "dark"] },
    depth_in: { type: ["number", "null"] },
    top_in: { type: ["number", "null"] },
  },
  required: ["status", "depth_in", "top_in"],
  additionalProperties: false,
};

function toBase64(bytes) {
  let s = "";
  for (let i = 0; i < bytes.length; i += 8192) s += String.fromCharCode.apply(null, bytes.subarray(i, i + 8192));
  return btoa(s);
}

// The photo's address ends in its UTC time: .../20261226/202955-37ec25.jpg
export function photoTime(url) {
  const m = /\/(\d{4})(\d\d)(\d\d)\/(\d\d)(\d\d)(\d\d)-/.exec(url);
  return m ? Date.UTC(m[1], m[2] - 1, m[3], m[4], m[5], m[6]) : null;
}

// Plain fetch rather than the Anthropic SDK: this file is pasted into the dashboard, with no build step.
// Returns { answer, usd }; answer is null when Claude didn't finish one. A failed request isn't billed and throws.
async function askClaude(env, bytes) {
  const res = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-api-key": env.ANTHROPIC_API_KEY, "anthropic-version": "2026-10-21" },
    body: JSON.stringify({
      model: env.SNOW_MODEL?.trim() || DEFAULT_SNOW_MODEL,
      max_tokens: MAX_REPLY_TOKENS,
      output_config: { effort: "medium", format: { type: "json_schema", schema: STAKE_SCHEMA } },
      messages: [{ role: "user", content: [
        { type: "image", source: { type: "url", url: REFERENCE_PHOTO } },
        { type: "image", source: { type: "base64", media_type: "image/jpeg", data: toBase64(bytes) } },
        { type: "text", text: STAKE_PROMPT },
      ] }],
    }),
  });
  if (!res.ok) throw new Error(`Claude returned ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const message = await res.json();
  const usage = message.usage;
  const usd = usage ? (usage.input_tokens * PRICE_IN + usage.output_tokens * PRICE_OUT) / 1e6 : MAX_READ_USD;
  // Anything but a finished answer (a refusal, a cut-off or invalid reply) is skipped; the next read tries again.
  if (message.stop_reason !== "end_turn") {
    console.error("Claude stopped early:", message.stop_reason);
    return { answer: null, usd };
  }
  return { answer: JSON.parse(message.content.findLast((b) => b.type === "text").text), usd };
}

// Turns Claude's answer into { status, depthIn, atLeast }. atLeast: the snow is this deep or deeper.
// A jump no storm could make is not trusted.
export function checkReading(answer, previous, now) {
  if (!answer) return { status: "unsure", depthIn: null };
  const mounded = answer.status === "mounded";
  if (answer.status !== "clear" && !mounded) return { status: answer.status, depthIn: null };
  const depth = mounded && num(answer.top_in) != null ? Math.min(answer.top_in, LENS_HEIGHT_IN) : num(answer.depth_in);
  if (depth == null || depth < 0 || depth > RULER_TOP_IN || (mounded && num(answer.top_in) == null)) return { status: "unsure", depthIn: null };
  const hours = previous ? Math.max(1, (now - previous.t) / HOUR) : Infinity;
  if (previous && depth - previous.depthIn > 4 * hours) return { status: "unsure", depthIn: null };
  return { status: answer.status, depthIn: toHalf(depth), ...(mounded && { atLeast: true }) };
}

async function readStake(env, now) {
  const camera = await readCamera(env);
  const lastStaff = (await readStaff(env)).sort((a, b) => a.t - b.t).at(-1);
  if (stillBuried(camera.last, lastStaff, now)) return;
  const budgetUsd = await monthBudget(env, now);
  if (overBudget(camera.spend, now, budgetUsd)) {
    if (camera.spend.alertedUsd !== budgetUsd && await alertBudget(env, now, budgetUsd)) {
      await env.HISTORY.put(CAMERA_KEY, JSON.stringify({ ...camera, spend: { ...camera.spend, alertedUsd: budgetUsd } }));
    }
    return;
  }
  const photo = await fetch(CAMERA_PHOTO);
  if (!photo.ok) throw new Error(`Camera returned ${photo.status}`);
  const taken = photoTime(photo.url);
  let reading = { status: "offline", depthIn: null }, usd = 0;
  if (taken == null || now - taken < 1.5 * HOUR) {
    const previous = [camera.readings.at(-1), lastStaff && { t: lastStaff.t, depthIn: lastStaff.cleared ? 0 : lastStaff.depthIn }]
      .filter(Boolean).sort((a, b) => a.t - b.t).at(-1);
    const asked = await askClaude(env, new Uint8Array(await photo.arrayBuffer()));
    usd = asked.usd;
    reading = checkReading(asked.answer, previous, now);
  }
  const start = seasonStart(now);
  const readings = camera.readings.filter((r) => r.t >= start);
  if (reading.depthIn != null) readings.push({ t: now, depthIn: reading.depthIn, ...(reading.atLeast && { atLeast: true }) });
  await env.HISTORY.put(CAMERA_KEY, JSON.stringify({
    readings, // At lens height there's nothing more to measure, so wait as if the ruler were buried.
    last: { t: now, status: reading.atLeast && reading.depthIn >= LENS_HEIGHT_IN ? "blocked" : reading.status },
    spend: { ...(camera.spend?.month === pacificDate(now).slice(0, 7) && camera.spend), month: pacificDate(now).slice(0, 7), usd: Math.round((spentUsd(camera.spend, now) + usd) * 1e5) / 1e5 },
  }));
}

async function snowExpected(now) {
  try {
    const res = await fetch(FORECAST_URL, { headers: { "User-Agent": "snow-stake-worker" } });
    if (!res.ok) throw new Error(`Weather Service returned ${res.status}`);
    return expectedSnowIn(await res.json(), now) >= SNOW_LIKELY_IN;
  } catch (err) {
    console.error("Snow forecast:", err);
    return false;
  }
}

// Runs in the first scheduled run of each camera hour. Returns whether it used that run.
async function snowJob(env, now) {
  if (!env.ANTHROPIC_API_KEY || new Date(now).getUTCMinutes() >= 5 || !cameraDue(now, null, true)) return false;
  const hours = [...DAILY_HOURS, (await readSettings(env)).remindHour];
  // Without a forecast, the reads at the set hours still run.
  const snowLikely = !hours.includes(pacificHour(now)) && await snowExpected(now);
  if (!cameraDue(now, null, snowLikely, hours)) return false;
  let tempF = null;
  try {
    const d = (await findDevice(env, keyParams(env))).lastData ?? {};
    if (now - d.dateutc < HOUR) tempF = num(d.tempf);
  } catch (err) {
    console.error("Temperature for the snow camera:", err);
  }
  if (!cameraDue(now, tempF, snowLikely, hours)) return false;
  await readStake(env, now);
  return true;
}

// ===== Clearing reminder: emails staff at closing when the board has snow on it =====

const CLEAR_FROM_IN = 1; // less than this isn't worth a trip out
const KNOWN_FOR_HOURS = 12; // an older reading doesn't say what's on the board now

// What's on the board, from whichever is newest: a staff reading, a camera reading, or what the camera
// last saw. Returns the reason to clear it, "" when it's fine, or null when nothing recent says.
export function boardNeedsClearing(lastStaff, lastCamera, last, now) {
  const seen = [
    ["blocked", "uneven"].includes(last?.status) && { t: last.t, why: last.status === "blocked" ? "Snow has covered the stake." : "There's a pile of snow on part of the board." },
    lastCamera && { t: lastCamera.t, depthIn: lastCamera.depthIn, atLeast: lastCamera.atLeast },
    lastStaff && { t: lastStaff.t, depthIn: lastStaff.cleared ? 0 : lastStaff.depthIn },
  ].filter((s) => s && now - s.t < KNOWN_FOR_HOURS * HOUR).sort((a, b) => a.t - b.t).at(-1);
  if (!seen) return null;
  if (seen.why) return seen.why;
  return seen.depthIn >= CLEAR_FROM_IN ? `There's about ${seen.depthIn}" ${seen.atLeast ? "or more " : ""}of snow on the board.` : "";
}

const pacificWeekday = (t) => new Date(`${pacificDate(t)}T12:00:00Z`).getUTCDay();

// Decides once a day, in the reminder's hour, after that hour's camera read has had 5 minutes to finish.
// A send that fails is tried again until the hour is up. Returns whether it used this run.
async function reminderJob(env, now) {
  if (!env.SENDGRID_API_KEY || new Date(now).getUTCMinutes() < 5 || !cameraDue(now, null, true)) return false;
  const { people, remindHour, remindDays } = await readSettings(env);
  const to = people.filter((p) => p.reminder);
  if (!to.length || pacificHour(now) !== remindHour || !remindDays.includes(pacificWeekday(now))) return false;
  const doneKey = `snow-reminder:${pacificDate(now)}`;
  if (await env.HISTORY.get(doneKey)) return false;
  const [staff, camera] = await Promise.all([readStaff(env), readCamera(env)]);
  let why = boardNeedsClearing(staff.sort((a, b) => a.t - b.t).at(-1), camera.readings.at(-1), camera.last, now);
  if (why == null && await snowExpected(now)) why = "Snow is expected tonight, and there's no recent reading of the board.";
  if (why && !(await sendEmail(env, to, "Please clear the snow stake before you go",
    `${why} Clearing it now lets the camera measure tonight's snow.\n\n1. Measure the snow at the stake.\n2. Clear the whole board.\n3. Save the reading: ${logPage(env)}`))) return true;
  await env.HISTORY.put(doneKey, why ? "sent" : "not needed", { expirationTtl: 3 * 86400 });
  return true;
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

export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") return new Response(null, { headers: CORS });
    const { pathname } = new URL(request.url);
    const isSnow = pathname === "/snow", isSettings = pathname === "/snow/settings";
    if (isSettings ? request.method !== "POST" : request.method !== "GET" && !(isSnow && request.method === "POST")) return json({ error: "Method not allowed" }, 405);
    if (isSnow || isSettings) {
      try {
        return isSettings ? await handleSettings(request, env) : await handleSnow(request, env, ctx);
      } catch (err) {
        console.error("Snow:", err);
        return json({ error: "Snow readings aren't available right now." }, 502);
      }
    }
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
    // One job per run, to stay inside the free plan's CPU limit.
    if (await snowJob(env, event.scheduledTime) || await reminderJob(env, event.scheduledTime)) return;
    await saveMissingDays(env);
  },
};
