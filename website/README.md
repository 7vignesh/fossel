# Fossel website (Next.js)

An evaluation of Next.js for fossel.app. **It is not deployed.** Production is still built by `scripts/build-site.mjs` from `index.html` and `site/`. Progress is tracked in [#351](https://github.com/7vignesh/fossel/issues/351), and the measured cost is in [MEASUREMENTS.md](MEASUREMENTS.md).

This is a separate npm project with its own lockfile. The root project never installs it, and it is not part of the published `fossel` package.

## Commands

Run these in `website/`. Tests and measurements need Node.js 22.

| Command | What it does |
|---|---|
| `npm ci` | Install |
| `npm run dev` | Development server |
| `npm run build` | Static build in `out/` |
| `npm run typecheck` | Type check |
| `npm test` | Compare `out/` with the current site in Chromium. Build first, and run `npx playwright install chromium-headless-shell` once |
| `npm run check:isolation` | Check that nothing here reaches the npm package |
| `npm run measure` | Repeat the measurements. Takes several minutes |

Next.js collects anonymous usage data from developers by default. Set `NEXT_TELEMETRY_DISABLED=1` to turn it off, as CI does.

## How it works

`scripts/prepare-content.mjs` runs the existing site generator and writes its output to `.generated/`. The docs text and CSS therefore have one source, in `site/` and `index.html`.

Only two docs pages are ported, so links to other pages lead nowhere in this build. `/framework-floor/` is an empty page that shows what the framework costs by itself.
