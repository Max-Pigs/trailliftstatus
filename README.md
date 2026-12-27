# Trail & Lift Status

Live status boards for Summit at Snoqualmie, served by GitHub Pages from `main`:
<https://max-pigs.github.io/trailliftstatus/>

| Page | URL | Shows |
| --- | --- | --- |
| `index.html` | `/trailliftstatus/` | Summit Central trails, Beginner → Expert then A–Z: open / closed / on hold, groomed |
| `lifts.html` | `/trailliftstatus/lifts.html` | Summit Central lifts and their status |
| `forecast.html` | `/trailliftstatus/forecast.html` | NWS Forecast (NWS only): active watches/warnings for the pass, new snow 24h/48h and snow level, next 6 periods with NWS's detailed descriptions |
| `hourly.html` | `/trailliftstatus/hourly.html` | NWS Hourly: next 48 hours as small charts on one time axis (temperature with freezing line, precip chance, new snow per 6h, snow level with the pass elevation, wind and gusts) plus a summary; hover and a table view in embeds |
| `discussion.html` | `/trailliftstatus/discussion.html` | NWS Forecast Discussion (Seattle office): synopsis, short term, long term. Covers western WA, not just the pass |
| `avalanche.html` | `/trailliftstatus/avalanche.html` | NWAC Avalanche Forecast for Snoqualmie Pass: danger by elevation band, bottom line, problems, discussion; NWAC's seasonal statement between seasons |
| `pass.html` | `/trailliftstatus/pass.html` | I-90 Overview: highway strip, chosen WSDOT cams west to east with which way each looks, short EB/WB restriction chips |
| `conditions.html` | `/trailliftstatus/conditions.html` | Snoqualmie Pass Conditions: full EB/WB restrictions, WSDOT road and weather report, travel time vs normal, I-90 alerts, 2 featured cams |
| `cameras.html` | `/trailliftstatus/cameras.html` | Not for signage: a map of the I-90 cams for choosing which ones `pass.html` shows |
| `weather.html` | `/trailliftstatus/weather.html` | Snow Conditions: base depth, 24h snow and surface for each base area |
| `station.html` | `/trailliftstatus/station.html` | Pigpen Weather Station: live readings from the Powderpigs Ambient Weather station (temperature with 24h high/low, wet bulb, wind, humidity, pressure trend, precipitation) and 24-hour history charts (always on for signage; in embeds, click a tile to open its chart); flags the station as offline after 30 minutes without a reading |
| `snow.html` | `/trailliftstatus/snow.html` | Pigpen Snow Totals: depth on the snow stake, new snow over 24h / 48h / 7 days, season total, daily new snow for 30 days, latest stake photo |

The same pages run on the digital signage screens (Yodeck, portrait or landscape)
and embed in the Knack app.

## Signage (Yodeck)

Use the plain URLs. Each page fills the screen with no scrolling, picks columns for
portrait or landscape, and shrinks its text only when the content wouldn't otherwise fit
(for example, a long trail name or more trails than usual). Checked at 1920×1080 and 1080×1920.
Column counts are the `--cols` / `--cols-portrait` values at the top of each page.

Every page refreshes itself every 5 minutes. If a refresh fails, the last good data stays on screen.

## Embedding in Knack

Add `?embed` to the page URL. The page then gets a transparent background, loses its
card shadow, and sizes to its content instead of filling the screen.

1. In Knack, go to **Settings → API & Code → JavaScript** and paste in [`knack/custom.js`](knack/custom.js).
   It resizes each embedded frame to fit, so there's no inner scrollbar or blank gap.
   Add it once and it covers every embed.
2. On any page, add a **Rich Text** view, switch it to HTML/source, and paste:

   ```html
   <iframe src="https://max-pigs.github.io/trailliftstatus/lifts.html?embed"
           style="width:100%;border:0;height:300px" title="Lift status"></iframe>
   ```

   Use `/trailliftstatus/?embed` for trails and `/trailliftstatus/weather.html?embed` for weather.
   The `300px` is only a starting height; the snippet from step 1 corrects it once the page loads.

Signage URLs stay as they are, without `?embed`.

To test locally, run `python3 -m http.server 8080` and open
<http://localhost:8080/knack/test.html>. It embeds all three pages the way Knack does.

## Weather sources, one per page

Each weather page shows a single source, so it's always clear whose forecast you're reading:
NWS (`forecast.html`, `hourly.html`, `discussion.html`), NWAC (`avalanche.html`), WSDOT (`conditions.html`), and the
resort feed (`weather.html`, Snow Conditions), plus the Powderpigs Ambient Weather station (`station.html`). NWS and NWAC are read straight from their public APIs
(no key, no worker). Long NWAC text is cut at whole paragraphs on signage; embeds show all of it.

## How it works

The pages fetch `https://snoq.max-4f5.workers.dev/`, a Cloudflare worker that proxies the
resort's status feed. The worker is not
in this repo.

- `common.js`: the worker URL, refresh interval and shared helpers
- `common.css`: page background, panel, status colors, and the embed styles
- `brand.css`: Powderpigs colors and fonts, copied from the "Powderpigs Design System" project in Claude Design. Pages use its `--color-*` tokens; change colors there, not in each page
- `assets/logo-pig.svg`: the pig logo shown before each page title
- `knack/`: the Knack resize snippet and a local embed test page
- `*.png`: difficulty and groomed icons. The feed calls green runs `novice`, which uses `Beginner.png`.

To show a different area, change `AREA` near the top of the script in `index.html` or `lifts.html`.

## I-90 cameras and road report

- **Which cams show, and which way they look:** open `cameras.html`, tick cams and set each one's
  facing (→ East, ← West, ⇄ Both), press Copy, and paste over `SHOWN_CAMERAS` and `CAMERA_FACING`
  in `cameras.js`. WSDOT's data doesn't say which way cams face, so this is ours to keep.
  The overview sorts cams west to east and picks the column count that makes the images largest.
- **Featured cams** on the conditions page: `FEATURED_CAMERAS` in `cameras.js`.
- **Camera catalog:** `data/i90-cameras.json` holds every active I-90 cam from North Bend to
  Ellensburg (name, milepost, location, image URL). Refresh it when WSDOT adds cams:
  `WSDOT_ACCESS_CODE=... python3 scripts/update_cameras.py`, then commit the JSON.
- **Road report, alerts, travel times:** WSDOT needs an access code and blocks browser requests, so
  the pages read it through a separate Cloudflare worker, `worker/wsdot.js`, deployed at
  `https://wsdot.max-4f5.workers.dev/` (`WSDOT_WORKER_URL` in `common.js`). Setup and update steps are
  at the top of that file. Never commit the access code; it lives only in the worker's secret.

## Split screens

Every page fits whatever box it's given, so Yodeck multi-zone layouts work. Checked at full screen,
half width (960×1080) and half height (1920×540). Text shrinks to fit, so busy pages in small zones
(e.g. conditions on a winter day at half height) get small; give those a bigger zone.

## Editing

There is no build step. Edit a file, open it in a browser to check it, and push to `main`.
Pushing to `main` publishes it live.

## Powderpigs weather station (Ambient Weather)

`station.html` reads the station through [`worker/ambient.js`](worker/ambient.js), a Cloudflare Worker
that keeps the Ambient API keys out of the public page. Setup steps are at the top of that file:
create an API key and an Application key at ambientweather.net, deploy the worker as `ambient`,
and add the keys as the secrets `AMBIENT_API_KEY` and `AMBIENT_APPLICATION_KEY`.

Ambient's tipping-bucket rain gauge only counts snow once it melts, unless it's heated,
so the precipitation numbers run low while it's snowing.

**Where readings are stored.** Ambient Weather's servers hold every reading. For the 24-hour charts the
worker asks Ambient each time (cached 5 minutes). For the 30-day and 12-month charts, a scheduled job in
the worker saves one summary per day (high, low, averages, top gust, rain total) to a Cloudflare KV
namespace bound as `HISTORY`, and fills in past days as far back as Ambient has them, up to a year.
Without the KV namespace the page offers only the 24-hour charts.

Wet bulb is calculated in the page from temperature and humidity.

## Snow stake

Brain V2 (the Powderpigs staff app) holds the snow stake readings. Staff enter them there, and Brain also reads the
stake camera, sends the clearing reminder and keeps the settings. This repo only shows the totals: `worker/ambient.js`
fetches them from Brain's public address (its `BRAIN_SNOW_URL` setting, setup step 6) and `snow.html` draws them.

If Brain doesn't answer, the worker sends the last totals it has for up to a day. After that, or before `BRAIN_SNOW_URL`
is set, `snow.html` says it couldn't load and the station page keeps showing rain.

When the stake shows new snow in the last 24 hours, and the rain gauge reads zero for the day or it's 34°F or colder,
the station's Precipitation tile shows the snow instead.

The station's embeds also chart total snowfall, adding up each day's new snow since the season's first reading. That
chart always covers the whole season, whichever range the other charts show. Without snow totals, it isn't there.

Beside our stake it draws the Northwest Avalanche Center's stations at Snoqualmie Pass and Alpental, once Brain sends
them (`stations`). Brain reads those every hour. Where our stake couldn't be read, Brain counts the pass station's snow in
our total and marks the day (`daily.station`), and the chart says so.

## Embedding in Wix (powderpigs.com)

In the Wix editor: **Add (+) → Embed Code → Embed a Site**, paste a page URL with `?embed`
(for example `https://max-pigs.github.io/trailliftstatus/station.html?embed`), and drag the box
to fit. Wix doesn't run the Knack resize script, so set the height by hand with a little room to spare.

The station has two embeds:

- `station.html?embed`: temperature, wind and precipitation as a thermometer, compass and rain gauge; click one to open its chart. The precipitation chart has buttons to switch to the season's total snowfall.
- `station.html?embed&details`: all the charts, always showing, with totals under them, for 24 hours, 30 days or 12 months, plus the season's total snowfall.

The snow totals page embeds the same way: `snow.html?embed`.
