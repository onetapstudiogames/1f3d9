import { POSTCARD_BLOCK_FONT_PATH, POSTCARD_HAND_FONT_PATH } from './asset-routes.ts'

// Styles the postcard page and the window's banner and envelope share: the
// fonts, the colors, the button, the lights and the front of the postcard.
// Everything applies only inside an element with class "postcards", because the
// window has its own --ink, --paper and friends. :where() adds no weight, so a
// plain ".btn" written after this overrides it. The fonts have their own names
// so that the window's own type, which asks for "Roboto Condensed", stays as is.
export const POSTCARD_SHARED_CSS = `
@font-face { font-family: "Postcard Block"; src: url("${POSTCARD_BLOCK_FONT_PATH}") format("woff2"); font-weight: 700 900; font-display: swap; }
@font-face { font-family: "Postcard Hand"; src: url("${POSTCARD_HAND_FONT_PATH}") format("woff2"); font-weight: 400; font-display: swap; }
.postcards {
  --night: #08111e; --night-soft: #0f1d30; --forest: #17406a; --edge: #06101c;
  --paper: #fff9e8; --paper-2: #e9e0c5; --ink: #15231d; --muted: #555e55;
  --brick: #c0392b; --brick-deep: #712413; --signal: #f3d27a; --sky: #a9c8e4; --glow: #2a5a86;
  --block: "Postcard Block", "Arial Narrow", "Aptos Narrow", system-ui, sans-serif;
  --hand: "Postcard Hand", "Segoe Print", "Bradley Hand", cursive;
  --mono: ui-monospace, "Cascadia Mono", Consolas, monospace;
  --slam: cubic-bezier(.2, 1.6, .4, 1); --out: cubic-bezier(.16, 1, .3, 1);
  color: var(--paper); font: 700 16px/1.35 var(--block);
}
:where(.postcards, .postcards *), :where(.postcards) *::before, :where(.postcards) *::after { box-sizing: border-box; }
.postcards[hidden], :where(.postcards) [hidden] { display: none !important; }
:where(.postcards) :focus-visible { outline: 3px solid var(--signal); outline-offset: 3px; }

:where(.postcards) .btn { padding: 11px 20px; color: var(--ink); background: var(--signal); border: 3px solid var(--edge); box-shadow: 4px 4px 0 rgba(0,0,0,.5); font: 900 17px/1 var(--block); text-transform: uppercase; cursor: pointer; }
:where(.postcards) .btn:hover { background: #ffdf83; }
:where(.postcards) .btn:active { transform: translate(3px, 3px); box-shadow: 1px 1px 0 rgba(0,0,0,.5); }
:where(.postcards) .btn.quiet { background: var(--forest); color: var(--paper); }
:where(.postcards) .btn.quiet:hover { background: #205488; }
:where(.postcards) .btn:disabled { opacity: .35; }

:where(.postcards) .card { position: absolute; inset: 0; container-type: inline-size; transform-style: preserve-3d; }
:where(.postcards) .side { position: absolute; inset: 0; background: var(--paper); border: 3px solid var(--edge); box-shadow: 9px 9px 0 rgba(0,0,0,.46); padding: 3cqw; backface-visibility: hidden; color: var(--ink); }
:where(.postcards) .pic { position: relative; width: 100%; height: 100%; overflow: hidden; color: var(--paper); background: var(--forest); }
:where(.postcards) .pic > canvas.bg { position: absolute; inset: 0; width: 100%; height: 100%; image-rendering: pixelated; }
:where(.postcards) .txt { position: relative; z-index: 2; padding: 6cqw 6cqw 0; }
:where(.postcards) .k { font: 400 9.4cqw/1 var(--hand); color: var(--signal); transform: rotate(-3deg); transform-origin: left; text-shadow: .5cqw .5cqw 0 var(--edge); }
:where(.postcards) .gap { height: 3cqw; }

:where(.postcards) .ll { display: grid; gap: 1cqw; justify-items: center; }
:where(.postcards) .ll > div { position: relative; }
:where(.postcards) .ll p { display: flex; margin: 0; }
:where(.postcards) .ll p.o { position: absolute; inset: 0; -webkit-text-stroke: .17em var(--paper); color: var(--paper); filter: drop-shadow(.08em .08em 0 var(--edge)); }
:where(.postcards) .ll p.f { position: relative; }
:where(.postcards) .ll span { font: 900 1em/.86 var(--block); letter-spacing: .035em; text-transform: uppercase; }
:where(.postcards) .ll b { font-weight: 900; color: transparent; -webkit-background-clip: text; background-clip: text; background-size: 3.4em 1em; image-rendering: pixelated; }

:where(.postcards) .lights { position: absolute; z-index: 4; left: -4px; right: -4px; top: -7px; height: 40px; overflow: hidden; pointer-events: none; }
:where(.postcards) .lights svg { display: block; width: 100%; height: 100%; }
@media (prefers-reduced-motion: no-preference) { :where(.postcards) .bulb { animation: blink 1.6s steps(1) infinite; } }
@keyframes blink { 0%, 60% { opacity: 1; } 61%, 100% { opacity: .28; } }
`
