# Frozen vigilant-fiesta program page mock

Offline snapshot of `https://www.nahcnuj.work/vigilant-fiesta/` (the #160
layout) used by the RTMPS VRT cases and browser tests in place of the live
program page. External ad/analytics scripts (`adsbygoogle`, `adm.shinobi.jp`,
`twq`, Google Analytics loader) are removed and the game entry bundle is stored
as `vigilant-fiesta/js/main.js.frozen` (served as `js/main.js`), but the page
structure, stylesheet, game script and consent/footer rendering are kept
unchanged so the rendered frame matches the live page (SSIM 1.0 on the
play-start frame). The frozen bundle keeps a non-source extension so CodeQL does
not flag third-party minified game code.

Start `vigilant-fiesta-program-mock.ts` (or serve the parent directory over HTTP)
so the URL contains `/vigilant-fiesta/` (which `isVigilantFiestaGameUrl` uses to
identify the game screen). Append `?e2e=1` for the deterministic e2e RNG used by
VRT.

To refresh after a game update, copy the site's `index.html` (with external
scripts stripped and `loadGa()` replaced by a no-op), `style.css`, and
`dist/main.js` (as `js/main.js.frozen`) from the program page, then recapture
the RTMPS VRT baselines in the reproduction environment.
