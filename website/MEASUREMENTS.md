# Cost of adopting Next.js

Measured on 2 January 2027 for issues #352 and #353. Raw data: [`measurements/baseline.json`](measurements/baseline.json) and [`measurements/foundation.json`](measurements/foundation.json).

## Result

The same docs page needs **136.7 KB of compressed JavaScript in Next.js, against 1.5 KB today**. An empty Next.js page already needs 135.3 KB, so almost all of it is the framework.

- **Ceiling:** the webpack build passes the 140 KB limit with 3.3 KB to spare. Turbopack, the Next.js default, does not: the same page is 140.8 KB.
- **Paint:** largest paint is about the same. Differences are within the spread between runs.
- **Main thread:** on the mobile profile, blocking time goes from 0 to between 132 and 155 ms. The migration plan proposed staying under 100 ms.

## Equivalent pages

`/docs/cli/` is the largest docs page and `/docs/gemini-cli/` is the smallest. Sizes are for a first visit. KB means 1,000 bytes.

| Brotli | Current `/docs/cli/` | Next.js | Current `/docs/gemini-cli/` | Next.js |
|---|---|---|---|---|
| JavaScript | 1.5 KB | 136.7 KB | 1.5 KB | 136.7 KB |
| HTML | 25.6 KB | 39.6 KB | 2.9 KB | 6.6 KB |
| CSS | 4.7 KB | 3.6 KB | 4.7 KB | 3.6 KB |
| **Total** | **31.8 KB** | **180.0 KB** | **9.1 KB** | **147.0 KB** |

The HTML grows because Next.js also embeds the page content as data for React. On `/docs/cli/` that adds 132 KB before compression.

| Initial JavaScript | Raw | gzip | Brotli |
|---|---|---|---|
| Current docs page | 4.0 KB | 1.4 KB | 1.5 KB |
| Empty Next.js page, webpack | 453.5 KB | 134.6 KB | 135.3 KB |
| Next.js docs page, webpack | 456.8 KB | 135.9 KB | 136.7 KB |
| Empty Next.js page, Turbopack | 459.2 KB | 137.0 KB | 139.5 KB |
| Next.js docs page, Turbopack | 462.3 KB | 138.3 KB | **140.8 KB, over the ceiling** |

## Page speed

Median of 15 loads. The range is in brackets for largest paint.

| Mobile | Current `/docs/cli/` | Next.js | Current `/docs/gemini-cli/` | Next.js |
|---|---|---|---|---|
| First Contentful Paint | 1,680 ms | 1,564 ms | 1,044 ms | 732 ms |
| Largest Contentful Paint | 1,680 ms (1,492 to 1,964) | 1,572 ms (744 to 1,728) | 1,044 ms (932 to 1,140) | 1,088 ms (1,024 to 1,204) |
| Cumulative Layout Shift (worst) | 0 | 0 | 0 | 0.0003 |
| Blocking time | 0 ms | 132 ms | 0 ms | 155 ms |
| Script execution | 7 ms | 261 ms | 8 ms | 250 ms |

| Desktop | Current `/docs/cli/` | Next.js | Current `/docs/gemini-cli/` | Next.js |
|---|---|---|---|---|
| First Contentful Paint | 296 ms | 316 ms | 232 ms | 240 ms |
| Largest Contentful Paint | 296 ms | 316 ms | 232 ms | 240 ms |
| Cumulative Layout Shift (worst) | 0 | 0 | 0 | 0 |
| Blocking time | 0 ms | 0 ms | 0 ms | 0 ms |
| Script execution | 1 ms | 30 ms | 1 ms | 28 ms |

The first paint ranges for Next.js on mobile are wide (528 to 1,728 ms on `/docs/cli/`), so do not read the lower medians as an improvement.

The current landing page, for phase 2: 1,464 ms largest paint, 0.0205 layout shift and 0 ms blocking on mobile; 292 ms, 0.012 and 0 ms on desktop.

## Build and dependencies

| | Current site | Next.js |
|---|---|---|
| Build time | 23 ms for 12 pages | 14.0 s for 3 pages (Turbopack: 4.7 s) |
| Direct dependencies | 0 | 3 runtime, 5 development |
| Packages in the lockfile | 0 | 96, including optional builds for other platforms |
| Installed size on Windows | 0 | 413 MB |

None of this reaches people who install `fossel`. `npm run check:isolation` verifies that.

## Conditions

- Both builds use the same static server, with no caching, and Brotli level 3. That level gives the transfer sizes `www.fossel.app` serves, to within a byte.
- Mobile: 390 by 844, CPU slowed 4 times, 150 ms latency, 1.6 Mbps down. Desktop: 1440 by 900, no CPU slowdown, 40 ms latency, 10 Mbps.
- Each load uses a new browser context. The two sites alternate, after one discarded warm-up round.
- Requests to other hosts are blocked for both builds, so web fonts and badges are not included.
- Blocking time is main-thread time beyond 50 ms per task after first paint. It is close to Total Blocking Time but is not a Lighthouse score.
- Build times are the median of 3 cold runs. The current site's builds run inside an already started Node.js process.
- Intel i5-1135G7, Windows, Node.js 22.21, Chromium 161. Timings vary by machine. Sizes do not.

Repeat with `npm run measure`.

## Recommendation

**Pause before phase 2, and continue only if the interactive features in #265 are a firm commitment.**

On its own, the migration gives visitors the same pages with about 135 KB more JavaScript and more mobile CPU work. What it offers is a component model for future features, and that matters only if they get built.

If it continues:

- Build with webpack. Turbopack fails the ceiling today.
- Treat the remaining 3.3 KB as the whole budget for landing-page code, and load any larger feature only when someone opens it.
- Decide whether about 150 ms of mobile blocking time is acceptable.

If it does not, the current generator can keep serving the site, and single features can be added as small standalone scripts. A framework that sends JavaScript only for interactive parts is another option, but has not been measured here.
