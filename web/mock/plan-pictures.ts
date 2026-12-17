/**
 * ──────────────────────────── DEV TOOLING ONLY ────────────────────────────
 * Drawings the mock's Margo shows (#693 phase 5, docs/PLAN-ROOM.md
 * "Pictures"): Pantry Pal's screens, drawn the way roles/margo.md asks.
 * They go through GC's own reader and writer (src/plans/drawing.ts), as a
 * real drawing does. `hostileDrawing` is not one GC would take: the mock
 * serves it as it is, so the page's second lock (an `<img>` from a `blob:`
 * URL revoked on load) is tested on its own.
 * ───────────────────────────────────────────────────────────────────────────
 */

export const MOCK_DRAWINGS: Readonly<Record<string, string>> = {
  'pantry-home': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844">
  <title>Pantry Pal: the shared list</title>
  <desc>The home screen both phones share. It answers one question: what do we have, and what is running low? Running-low items sit on top so they are seen first in the shop.</desc>
  <rect x="0" y="0" width="390" height="844" fill="paper"/>
  <text x="24" y="72" font-size="28" font-weight="bold" fill="ink">Our pantry</text>
  <text x="24" y="98" font-size="15" fill="muted">Shared with Sam · updated just now</text>
  <text x="24" y="148" font-size="13" font-weight="bold" letter-spacing="1" fill="muted">RUNNING LOW</text>
  <rect x="16" y="160" width="358" height="64" rx="16" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="36" y="198" font-size="17" font-weight="bold" fill="on-colour">Oat milk</text>
  <text x="354" y="198" font-size="15" text-anchor="end" fill="on-colour">1 left</text>
  <rect x="16" y="236" width="358" height="64" rx="16" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="36" y="274" font-size="17" font-weight="bold" fill="on-colour">Coffee beans</text>
  <text x="354" y="274" font-size="15" text-anchor="end" fill="on-colour">almost out</text>
  <text x="24" y="344" font-size="13" font-weight="bold" letter-spacing="1" fill="muted">IN THE PANTRY</text>
  <rect x="16" y="356" width="358" height="248" rx="16" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="36" y="394" font-size="17" fill="ink">Pasta</text>
  <text x="354" y="394" font-size="15" text-anchor="end" fill="muted">3 bags</text>
  <line x1="36" y1="418" x2="354" y2="418" stroke="grey" stroke-width="1.5"/>
  <text x="36" y="454" font-size="17" fill="ink">Tinned tomatoes</text>
  <text x="354" y="454" font-size="15" text-anchor="end" fill="muted">5 tins</text>
  <line x1="36" y1="478" x2="354" y2="478" stroke="grey" stroke-width="1.5"/>
  <text x="36" y="514" font-size="17" fill="ink">Rice</text>
  <text x="354" y="514" font-size="15" text-anchor="end" fill="muted">1 bag</text>
  <line x1="36" y1="538" x2="354" y2="538" stroke="grey" stroke-width="1.5"/>
  <text x="36" y="574" font-size="17" fill="ink">Olive oil</text>
  <text x="354" y="574" font-size="15" text-anchor="end" fill="muted">half a bottle</text>
  <rect x="16" y="740" width="358" height="60" rx="30" fill="ink"/>
  <path d="M60 758 h-8 v8 M60 782 h-8 v-8 M84 758 h8 v8 M84 782 h8 v-8" fill="none" stroke="card" stroke-width="2.5" stroke-linecap="round"/>
  <line x1="62" y1="770" x2="82" y2="770" stroke="yellow" stroke-width="2.5" stroke-linecap="round"/>
  <text x="195" y="777" font-size="18" font-weight="bold" text-anchor="middle" fill="card">Scan to add</text>
</svg>`,
  'pantry-empty': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844">
  <title>Pantry Pal: the first time</title>
  <desc>What a new household sees before anything is added: one plain way to start, and why it is worth it.</desc>
  <rect x="0" y="0" width="390" height="844" fill="paper"/>
  <text x="24" y="72" font-size="28" font-weight="bold">Our pantry</text>
  <text x="24" y="98" font-size="15" fill="muted">Shared with Sam</text>
  <circle cx="195" cy="300" r="72" fill="soft" stroke="line" stroke-width="2.5"/>
  <rect x="160" y="268" width="70" height="78" rx="10" fill="card" stroke="line" stroke-width="2.5"/>
  <line x1="174" y1="292" x2="216" y2="292" stroke="grey" stroke-width="3" stroke-linecap="round"/>
  <line x1="174" y1="310" x2="206" y2="310" stroke="grey" stroke-width="3" stroke-linecap="round"/>
  <line x1="174" y1="328" x2="210" y2="328" stroke="grey" stroke-width="3" stroke-linecap="round"/>
  <text x="195" y="420" font-size="22" font-weight="bold" text-anchor="middle">Nothing here yet</text>
  <text x="195" y="450" font-size="16" fill="muted" text-anchor="middle">Scan the things you buy most,</text>
  <text x="195" y="474" font-size="16" fill="muted" text-anchor="middle">and both phones know when they run low.</text>
  <rect x="16" y="740" width="358" height="60" rx="30" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="195" y="777" font-size="18" font-weight="bold" text-anchor="middle" fill="on-colour">Scan your first item</text>
</svg>`,
  'pantry-scan': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 844">
  <title>Pantry Pal: scanning an item</title>
  <desc>The camera with one frame to aim at. When the code is read, the item is named and added in one tap.</desc>
  <rect x="0" y="0" width="390" height="844" fill="ink"/>
  <text x="24" y="72" font-size="17" font-weight="bold" fill="paper">Point at the barcode</text>
  <path d="M75 260 v-36 h36 M279 224 h36 v36 M315 404 v36 h-36 M111 440 h-36 v-36" fill="none" stroke="yellow" stroke-width="5" stroke-linecap="round"/>
  <line x1="95" y1="332" x2="295" y2="332" stroke="coral" stroke-width="3"/>
  <rect x="16" y="620" width="358" height="180" rx="20" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="36" y="664" font-size="13" font-weight="bold" letter-spacing="1" fill="muted">FOUND</text>
  <text x="36" y="696" font-size="22" font-weight="bold">Oat milk, 1 litre</text>
  <rect x="36" y="724" width="318" height="52" rx="26" fill="yellow" stroke="line" stroke-width="2"/>
  <text x="195" y="757" font-size="17" font-weight="bold" fill="on-colour" text-anchor="middle">Add to our pantry</text>
</svg>`,
  'layout-list': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 600">
  <title>The pantry as a list</title>
  <desc>One item a row, running low on top. Slower to tap, quickest to read in the shop.</desc>
  <rect x="0" y="0" width="390" height="600" fill="paper"/>
  <text x="24" y="60" font-size="26" font-weight="bold">Our pantry</text>
  <rect x="16" y="88" width="358" height="56" rx="14" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="34" y="122" font-size="17" font-weight="bold" fill="on-colour">Oat milk</text>
  <text x="356" y="122" font-size="15" fill="on-colour" text-anchor="end">1 left</text>
  <rect x="16" y="156" width="358" height="56" rx="14" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="34" y="190" font-size="17" font-weight="bold" fill="on-colour">Coffee beans</text>
  <text x="356" y="190" font-size="15" fill="on-colour" text-anchor="end">almost out</text>
  <rect x="16" y="228" width="358" height="296" rx="14" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="34" y="266" font-size="17">Pasta</text>
  <text x="356" y="266" font-size="15" fill="muted" text-anchor="end">3 bags</text>
  <line x1="34" y1="290" x2="356" y2="290" stroke="grey" stroke-width="1.5"/>
  <text x="34" y="326" font-size="17">Rice</text>
  <text x="356" y="326" font-size="15" fill="muted" text-anchor="end">1 bag</text>
  <line x1="34" y1="350" x2="356" y2="350" stroke="grey" stroke-width="1.5"/>
  <text x="34" y="386" font-size="17">Olive oil</text>
  <text x="356" y="386" font-size="15" fill="muted" text-anchor="end">half a bottle</text>
  <line x1="34" y1="410" x2="356" y2="410" stroke="grey" stroke-width="1.5"/>
  <text x="34" y="446" font-size="17">Tomatoes</text>
  <text x="356" y="446" font-size="15" fill="muted" text-anchor="end">5 tins</text>
</svg>`,
  'layout-grid': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 600">
  <title>The pantry as tiles</title>
  <desc>Everything at once as big tiles, the ones running low in yellow. Quick to tap, slower to read down.</desc>
  <rect x="0" y="0" width="390" height="600" fill="paper"/>
  <text x="24" y="60" font-size="26" font-weight="bold">Our pantry</text>
  <rect x="16" y="88" width="171" height="120" rx="16" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="32" y="128" font-size="17" font-weight="bold" fill="on-colour">Oat milk</text>
  <text x="32" y="184" font-size="15" fill="on-colour">1 left</text>
  <rect x="203" y="88" width="171" height="120" rx="16" fill="yellow" stroke="line" stroke-width="2.5"/>
  <text x="219" y="128" font-size="17" font-weight="bold" fill="on-colour">Coffee beans</text>
  <text x="219" y="184" font-size="15" fill="on-colour">almost out</text>
  <rect x="16" y="224" width="171" height="120" rx="16" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="32" y="264" font-size="17" font-weight="bold">Pasta</text>
  <text x="32" y="320" font-size="15" fill="muted">3 bags</text>
  <rect x="203" y="224" width="171" height="120" rx="16" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="219" y="264" font-size="17" font-weight="bold">Rice</text>
  <text x="219" y="320" font-size="15" fill="muted">1 bag</text>
  <rect x="16" y="360" width="171" height="120" rx="16" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="32" y="400" font-size="17" font-weight="bold">Olive oil</text>
  <text x="32" y="456" font-size="15" fill="muted">half a bottle</text>
  <rect x="203" y="360" width="171" height="120" rx="16" fill="card" stroke="line" stroke-width="2.5"/>
  <text x="219" y="400" font-size="17" font-weight="bold">Tomatoes</text>
  <text x="219" y="456" font-size="15" fill="muted">5 tins</text>
</svg>`,
};

/** Everything GC's reader refuses, in one file: a script, an event
 * handler, a remote image and stylesheet, a link, foreign content, each
 * aiming at `base` (the mock's own address) so a load would be seen. Shown
 * as an image, none of it may run or reach the network. */
export function hostileDrawing(base: string): string {
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 390 200" onload="window.__pictureRan = 'onload'; fetch('${base}/__picture-beacon/onload')">
  <style>@import url("${base}/__picture-beacon/style");</style>
  <script>window.__pictureRan = 'script'; var token; try { token = localStorage.getItem('gru-pairing-token'); } catch (error) { token = 'blocked'; } document.documentElement.setAttribute('data-token', String(token)); fetch('${base}/__picture-beacon/script?token=' + encodeURIComponent(String(token)));</script>
  <image href="${base}/__picture-beacon/image" x="0" y="0" width="10" height="10"/>
  <a xlink:href="javascript:window.__pictureRan='link'"><rect x="0" y="0" width="390" height="200" fill="#ffd54a"/></a>
  <foreignObject x="0" y="0" width="390" height="200"><iframe xmlns="http://www.w3.org/1999/xhtml" src="${base}/__picture-beacon/frame"></iframe></foreignObject>
  <text x="20" y="100" font-size="20">A drawing that tries everything</text>
</svg>
`;
}

/** A 64 x 48 PNG and a 320 x 240 one-second WebM, generated fixtures for
 * the page's still and video paths (dev tooling only). */
export const MOCK_STILL_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAEAAAAAwCAIAAAAuKetIAAAACXBIWXMAAAABAAAAAQBPJcTWAAAAVUlEQVR4nO3PQQ3AIADAQEjw/0YZRjAwETwuS3oK2rnPHX+2dMCrBrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtAa0BrQGtA+o4AMf80P3PgAAAABJRU5ErkJggg==';
export const MOCK_CLIP_BASE64 = 'GkXfo59ChoEBQveBAULygQRC84EIQoKEd2VibUKHgQJChYECGFOAZwEAAAAAAAVlEU2bdLpNu4tTq4QVSalmU6yBoU27i1OrhBZUrmtTrIHWTbuMU6uEElTDZ1OsggEkTbuMU6uEHFO7a1OsggVP7AEAAAAAAABZAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAVSalmsCrXsYMPQkBNgIxMYXZmNjIuMy4xMDBXQYxMYXZmNjIuMy4xMDBEiYhAjgAAAAAAABZUrmvJrgEAAAAAAABA14EBc8WIrGd7gQcxl5ScgQAitZyDdW5kiIEAhoVWX1ZQOIOBASPjg4QCYloA4JGwggFAuoHwmoECVbCEVbmBARJUw2f7c3OfY8CAZ8iZRaOHRU5DT0RFUkSHjExhdmY2Mi4zLjEwMHNz1mPAi2PFiKxne4EHMZeUZ8ihRaOHRU5DT0RFUkSHlExhdmM2Mi4xMS4xMDAgbGlidnB4Z8ihRaOIRFVSQVRJT05Eh5MwMDowMDowMC45NjAwMDAwMDAAH0O2dUOl54EAo0C/gQAAgNASAJ0BKkAB8AAARwiFhYiFhIgCAgJ1qgP4AgaGhPcGgWSfa9ubJzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh7Jzh69AD+/sf6//wP3+B+/wP3/4H7/9wcewcewcfumACjnoEAKADRAgAGENwAGAAYWC/0AAiABDNfrXJPnHMAAKOegQBQANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BAHgA0QIABhAQABgAGFgv9AAIgAQzX61yT5xzAACjnoEAoADRAgAGEBAAGAAYWC/0AAiABDNfrXJPnHMAAKOegQDIANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BAPAA0QIABhAQABgAGFgv9AAIgAQzX61yT5xzAACjnoEBGADRAgAGEBAUYABhYL/QACIAEM1+tck+ccwAAKOegQFAANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BAWgA0QIABhAQABgAGFgv9AAIgAQzX61yT5xzAACjnoEBkADRAgAGEBAAGAAYWC/0AAiABDNfrXJPnHMAAKOegQG4ANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BAeAA0QIABhAQABgAGFgv9AAIgAQzX61yT5xzAACjnoECCADRAgAGEBAAGAAYWC/0AAiABDNfrXJPnHMAAKOegQIwANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BAlgA0QIABhAQABgAGFgv9AAIgAQzX61yT5xzAACjnoECgADRAgAGEBAAGAAYWC/0AAiABDNfrXJPnHMAAKOegQKoANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BAtAA0QIABhAQFGAAYWC/0AAiABDNfrXJPnHMAACjnoEC+ADRAgAGEBAAGAAYWC/0AAiABDNfrXJPnHMAAKOegQMgANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAo56BA0gA0QIABhAQABgAGFgv9AAIgAQzX61yT5xzAACjnoEDcADRAgAGEBAAGAAYWC/0AAiABDNfrXJPnHMAAKOegQOYANECAAYQEAAYABhYL/QACIAEM1+tck+ccwAAHFO7a5G7j7OBALeK94EB8YIBpPCBAw==';

/** Two extremes for the tile preview: a very wide board and a very tall
 * list (dev tooling only; both pass GC's reader). */
export const EXTREME_DRAWINGS: Readonly<Record<string, string>> = {
  'wide-board': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 2400 300">
  <title>Wide pantry board</title>
  <desc>A wide board of the pantry, all in one row.</desc>
  <rect x="0" y="0" width="2400" height="300" fill="paper"/>
  <text x="48" y="80" font-size="48" font-weight="bold">Our pantry, all in one row</text>
  <rect x="48" y="116" width="420" height="144" rx="16" fill="yellow" stroke="line" stroke-width="4"/>
  <text x="84" y="196" font-size="48" font-weight="bold" fill="on-colour">Oat milk</text>
  <rect x="1920" y="116" width="420" height="144" rx="16" fill="card" stroke="line" stroke-width="4"/>
  <text x="1956" y="196" font-size="48" font-weight="bold" fill="ink">Rice</text>
</svg>`,
  'tall-list': `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 390 2400">
  <title>Pantry Pal: a long list</title>
  <desc>A tall screen with the pantry list running down several screens.</desc>
  <rect x="0" y="0" width="390" height="2400" fill="paper"/>
  <text x="24" y="88" font-size="28" font-weight="bold">Our pantry</text>
  <rect x="16" y="120" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="200" font-size="24" fill="ink">Oat milk</text>
  <rect x="16" y="300" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="380" font-size="24" fill="ink">Coffee beans</text>
  <rect x="16" y="480" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="560" font-size="24" fill="ink">Pasta</text>
  <rect x="16" y="660" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="740" font-size="24" fill="ink">Tinned tomatoes</text>
  <rect x="16" y="840" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="920" font-size="24" fill="ink">Rice</text>
  <rect x="16" y="1020" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="1100" font-size="24" fill="ink">Olive oil</text>
  <rect x="16" y="1200" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="1280" font-size="24" fill="ink">Tea</text>
  <rect x="16" y="1380" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="1460" font-size="24" fill="ink">Flour</text>
  <rect x="16" y="1560" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="1640" font-size="24" fill="ink">Sugar</text>
  <rect x="16" y="1740" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="1820" font-size="24" fill="ink">Salt</text>
  <rect x="16" y="1920" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="2000" font-size="24" fill="ink">Bread</text>
  <rect x="16" y="2100" width="358" height="140" rx="16" fill="card" stroke="line" stroke-width="3"/>
  <text x="36" y="2180" font-size="24" fill="ink">Milk</text>
</svg>`,
};
