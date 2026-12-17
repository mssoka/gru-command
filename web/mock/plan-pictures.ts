/**
 * ──────────────────────────── DEV TOOLING ONLY ────────────────────────────
 * Drawings the mock's Margo shows (#693 phase 5, docs/PLAN-ROOM.md
 * "Pictures"): Pantry Pal's screens, drawn the way roles/margo.md asks.
 * They go through GC's own reader and writer (src/plans/drawing.ts), as a
 * real drawing does. `hostileDrawing` is not one GC would take: the mock
 * serves it as it is, so the page's second lock (an `<img>` from a `data:`
 * URL) is tested on its own.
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
