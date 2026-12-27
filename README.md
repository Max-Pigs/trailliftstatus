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
| `snow-settings.html` | `/trailliftstatus/snow-settings.html` | Not for signage: who gets snow stake emails, when the clearing reminder goes out, and this month's camera budget (needs the owner PIN) |
| `snow-log.html` | `/trailliftstatus/snow-log.html` | Not for signage: the phone form where staff save a stake reading (needs the staff PIN) |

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

`snow.html` and `snow-log.html` use the same worker and KV namespace (setup step 6 in `worker/ambient.js`).
Staff readings are the official numbers: measure, clear the whole board, save the depth.
The daily total is the sum of what was measured, so a forgotten clearing needs the "I cleared the board" box unticked.

Between staff readings, the worker can have Claude read the ruler from the stake camera. It fills gaps only:
- **When:** every hour, day and night, when the National Weather Service expects half an inch or more at the pass
  over the next 6 hours or so; otherwise 7 AM, 3 PM and the clearing reminder's hour. October through April, at 36°F or colder. If snow
  fills the view, it waits 3 hours before looking again, or until staff save a reading. Settings: `DAILY_HOURS`,
  `SNOW_LIKELY_IN`, `BURIED_WAIT_HOURS`, `CAMERA_MONTHS`, `SNOW_TEMP_F`.
- **Mounds:** snow often piles up in front of the ruler. The reading is then the mark level with the top of the pile,
  shown as "or deeper". It stops at `LENS_HEIGHT_IN` (10), about the lens's height above the board: a pile higher than
  the lens looks deeper than it is. Snow that visibly meets the ruler is read all the way up to 15. A pile beside a bare ruler is usually left over from clearing, so it isn't read.
- **Night:** the camera is infrared after dark and the ruler's marks vanish, but the snow line still shows. Claude
  compares its height with `assets/stake-reference.jpg`, a daylight photo with the inches marked. **If the camera
  or the stake moves, that photo has to be remade**, or readings will be wrong.
- **Cost:** the worker adds up what each read cost and stops for the month before passing `MONTHLY_BUDGET_USD` ($20).
  It then emails the people ticked for it on `snow-settings.html`, where the budget can be raised for that month only.
  Prices are for Claude Opus 5.6 ($4 in / $20 out per million tokens, December 2026); update `PRICE_IN` and
  `PRICE_OUT` if you set a more expensive `SNOW_MODEL`.
- **Off switch:** delete the `ANTHROPIC_API_KEY` secret.

At closing (9 PM unless changed on `snow-settings.html`), the worker emails the people ticked for the clearing reminder
if the board has an inch or more of snow on it, the stake is covered, or snow is expected and there's no recent reading.
It sends at most one a day, October through April, and none if staff have just cleared the board. Emails go through
SendGrid (`SENDGRID_API_KEY`); without the key none are sent. The list is kept in KV, never in this repo.

Brain V2 can manage all of this too. Its hub calls `POST /snow` and `POST /snow/settings` with the `BRAIN_KEY` secret in
place of a PIN, and Brain decides who may save readings or change settings. Set `SNOW_LOG_URL` and `SNOW_SETTINGS_URL` to
point the emails at Brain's pages.

When the stake shows new snow in the last 24 hours, and the rain gauge reads zero for the day or it's 34°F or colder,
the station's Precipitation tile shows the snow instead.

## Embedding in Wix (powderpigs.com)

In the Wix editor: **Add (+) → Embed Code → Embed a Site**, paste a page URL with `?embed`
(for example `https://max-pigs.github.io/trailliftstatus/station.html?embed`), and drag the box
to fit. Wix doesn't run the Knack resize script, so set the height by hand with a little room to spare.

The station has two embeds:

- `station.html?embed`: temperature, wind and precipitation as a thermometer, compass and rain gauge; click one to open its chart.
- `station.html?embed&details`: all five charts, always showing, with totals under them, for 24 hours, 30 days or 12 months.

The snow totals page embeds the same way: `snow.html?embed`.
