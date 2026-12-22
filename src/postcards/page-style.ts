import { POSTCARD_SHARED_CSS } from './shared-style.ts'

// The postcard page's own styles, after the shared ones. Sizes inside a card are in cqw, a
// hundredth of the card's width, so a card looks the same on a phone and on a big screen.
export const POSTCARD_PAGE_CSS = `${POSTCARD_SHARED_CSS}
/* A table at night, one postcard at a time. Colors and type come from the city window. */
:root { color-scheme: dark; }
html, body { height: 100%; margin: 0; overflow: hidden; }
body {
  height: 100dvh;
  background:
    linear-gradient(rgba(255,255,255,.025) 1px, transparent 1px) 0 0/2.2rem 2.2rem,
    linear-gradient(90deg, rgba(255,255,255,.025) 1px, transparent 1px) 0 0/2.2rem 2.2rem,
    radial-gradient(circle at 50% 30%, var(--glow), var(--night-soft) 55%, var(--night)) var(--night);
}
h1, h2 { margin: 0; }
button, input { font: inherit; }
button { cursor: pointer; }
a.btn { text-decoration: none; }
#snow { position: fixed; inset: 0; width: 100%; height: 100%; pointer-events: none; z-index: 5; image-rendering: pixelated; }

/* names as you type, the way the window's own search does it */
.pickwrap { position: relative; flex: 1; min-width: 0; display: flex; }
.list { position: absolute; z-index: 20; left: 0; right: 0; top: calc(100% + 3px); max-height: 246px; overflow-y: auto; margin: 0; padding: 0; list-style: none; text-align: left; background: #fffef8; color: var(--ink); border: 3px solid var(--edge); box-shadow: 6px 6px 0 rgba(0,0,0,.4); touch-action: pan-y; }
.list li { display: grid; grid-template-columns: 30px minmax(0,1fr) auto; align-items: center; gap: 10px; padding: 8px 10px; border-bottom: 1px solid #cdd3cf; cursor: pointer; font: 700 17px/1.1 var(--block); }
.list li[aria-selected="true"], .list li:hover { background: #d5e4f2; box-shadow: inset 5px 0 0 var(--forest); }
.list img { width: 30px; height: 30px; image-rendering: pixelated; background: var(--sky); }
.list span { overflow-wrap: anywhere; }
.list small { font: 700 12px/1 var(--mono); color: var(--muted); }
.fine { padding: 2.4cqw 0 0; margin: 0; font: 700 3.7cqw/1.3 var(--mono); color: var(--muted); }
#close { position: absolute; z-index: 1; right: 16px; top: 16px; padding: 9px 14px; font-size: 15px; }

.btn.hot { background: var(--brick); color: #fff; }
.btn.hot:hover { background: #d4513f; }

/* start */
#start { height: 100%; overflow: hidden auto; display: grid; place-content: safe center; justify-items: center; gap: 26px; padding: 24px 20px; }
#start:focus { outline: none; }
/* While a shared link loads there is only the cover. */
#start.cover > :not(#hero) { display: none; }
#start .card { position: relative; inset: auto; width: min(84vw, 400px); aspect-ratio: 3/2; height: auto; transform: rotate(-3deg); }
#start form { display: grid; grid-template-columns: minmax(0, 1fr); gap: 10px; width: min(88vw, 400px); }
#start label { font: 900 22px/1 var(--block); text-transform: uppercase; letter-spacing: -.02em; }
.row { display: flex; gap: 10px; }
.row input { flex: 1; min-width: 0; padding: 12px 13px; border: 3px solid var(--edge); background: var(--paper); color: var(--ink); font: 700 18px/1.2 var(--block); border-radius: 0; }
#miss { margin: 0; color: var(--signal); min-height: 1.3em; overflow-wrap: anywhere; }
.how { width: min(88vw, 400px); font: 700 14px/1.45 var(--mono); }
.how summary { width: max-content; cursor: pointer; }
.how p { margin: 10px 0 0; }
.how a { color: var(--signal); }
noscript p { margin: 0; padding: 80px 20px 0; text-align: center; }

/* show */
#show { height: 100%; display: flex; flex-direction: column; align-items: center; padding: 12px 0 14px; }
#bars { display: flex; gap: 5px; width: min(100%, 460px); padding: 0 16px 10px; }
#bars i { flex: 1; height: 5px; background: rgba(255,249,232,.22); position: relative; overflow: hidden; }
#bars i::after { content: ""; position: absolute; inset: 0; background: var(--signal); transform: scaleX(0); transform-origin: left; transition: transform .45s var(--out); }
#bars i.on::after { transform: none; }
#table { position: relative; flex: 1; min-height: 0; width: 100%; perspective: 1500px; touch-action: pan-y; }
#foot { display: flex; justify-content: space-between; width: min(100%, 460px); padding: 14px 16px 0; }

/* the postcard */
.card {
  --w: min(100vw - 34px, (100dvh - 150px) * .7, 430px);
  position: absolute; left: 50%; top: 50%; width: var(--w); height: calc(var(--w) / .7); margin: calc(var(--w) / -1.4) 0 0 calc(var(--w) / -2);
  container-type: inline-size; transform-style: preserve-3d;
}
#start .card { margin: 0; }
.h { font: 900 15cqw/.86 var(--block); text-transform: uppercase; letter-spacing: -.035em; text-shadow: .8cqw .8cqw 0 var(--edge); overflow-wrap: anywhere; }
.s { font: 700 6.2cqw/1.15 var(--block); text-shadow: .45cqw .45cqw 0 var(--edge); text-wrap: balance; }
.n { font: 900 28cqw/.82 var(--block); letter-spacing: -.05em; color: var(--signal); text-shadow: 1cqw 1cqw 0 var(--edge); font-variant-numeric: tabular-nums; }

.strip { position: absolute; z-index: 2; left: 0; right: 0; bottom: 0; padding: 2.4cqw 4cqw; background: var(--forest); border-top: 3px solid var(--edge); font: 700 4cqw/1.2 var(--mono); color: var(--paper); text-align: center; }

/* street signs */
.pole { position: absolute; z-index: 1; left: 50%; bottom: 0; top: 31cqw; width: 3.4cqw; margin-left: -1.7cqw; background: linear-gradient(90deg, #7e8a85, #cbd3cf 40%, #56605c); border: 2px solid var(--edge); }
.signs { position: relative; z-index: 2; display: grid; gap: 3.4cqw; padding: 5cqw 4cqw 0; }
.sg { width: 78%; display: flex; align-items: baseline; justify-content: space-between; gap: 3cqw; padding: 2.3cqw 4cqw 2.5cqw; background: #1c6a4f; color: #fff; border: .9cqw solid #fff; outline: 3px solid var(--edge); font: 900 9.6cqw/1 var(--block); letter-spacing: -.02em; }
.sg:nth-child(even) { margin-left: 22%; background: var(--brick); }
.sg b { min-width: 0; overflow-wrap: anywhere; }
.sg small { font: 700 3.5cqw/1 var(--mono); opacity: .9; white-space: nowrap; letter-spacing: 0; }

/* rolling number plate */
.plate { display: inline-flex; gap: 1.4cqw; padding: 2.6cqw 3cqw; background: var(--edge); border: 1.2cqw solid var(--signal); }
.roll { height: 50cqw; width: 29cqw; overflow: hidden; background: var(--paper); color: var(--ink); }
.roll div { white-space: pre; font: 900 55cqw/50cqw var(--block); text-align: center; letter-spacing: -.05em; }
.rays { position: absolute; left: 50%; top: 46%; width: 240%; aspect-ratio: 1; margin: -120% 0 0 -120%; background: repeating-conic-gradient(var(--brick) 0 9deg, #c4502f 9deg 18deg); }

/* door buzzer */
.panel { position: relative; z-index: 2; margin: 5cqw 5cqw 0; padding: 4cqw; background: linear-gradient(135deg, #cfc7ad, #a79f86); border: 3px solid var(--edge); box-shadow: 1.6cqw 1.6cqw 0 rgba(0,0,0,.45); display: grid; gap: 2.6cqw; }
.bz { display: grid; grid-template-columns: 11cqw minmax(0,1fr) auto 7cqw; gap: 2.6cqw; align-items: center; padding: 1.6cqw 2cqw; background: var(--paper); color: var(--ink); border: 2px solid var(--edge); }
.bz canvas { width: 11cqw; height: 11cqw; image-rendering: pixelated; background: var(--sky); }
.bz b { font: 900 7cqw/1 var(--block); overflow-wrap: anywhere; letter-spacing: -.02em; }
.bz small { font: 700 3.4cqw/1 var(--mono); color: var(--muted); }
.bz i { width: 7cqw; height: 7cqw; border-radius: 50%; background: var(--signal); border: 2px solid var(--edge); }

/* race */
.month { position: absolute; z-index: 2; right: 5cqw; top: 5cqw; padding: 1cqw 2.4cqw; background: var(--edge); color: var(--signal); font: 900 8cqw/1 var(--block); border: .7cqw solid var(--signal); }
.road { position: absolute; z-index: 2; left: 0; right: 0; bottom: 0; background: #23302b; border-top: 3px solid var(--edge); }
.lane { position: relative; height: 21.5cqw; border-bottom: .8cqw dashed rgba(255,249,232,.35); }
.lane:last-child { border: 0; }
.lane b { position: absolute; left: 4cqw; top: 1.6cqw; font-weight: 900; line-height: 1; }
.lane small { position: absolute; right: 4cqw; top: 2cqw; font: 700 3.6cqw/1 var(--mono); color: var(--signal); }
.car { position: absolute; left: 4cqw; bottom: 1.8cqw; width: 17cqw; height: 11cqw; background: var(--brick); border: 2px solid var(--edge); border-radius: 1cqw 2.5cqw 0 0; transition: transform .62s linear; }
.lane:nth-child(2n) .car { background: #1f7a8a; }
.lane:nth-child(3n) .car { background: #d9a72f; }
.car canvas { position: absolute; left: 4cqw; top: .9cqw; width: 7.4cqw; height: 7.4cqw; image-rendering: pixelated; background: var(--sky); border: 1px solid var(--edge); }
.car::before, .car::after { content: ""; position: absolute; bottom: -1.5cqw; width: 4cqw; height: 4cqw; border-radius: 50%; background: #0b1714; border: .9cqw solid #cbd3cf; }
.car::before { left: 1.6cqw; }
.car::after { right: 1.6cqw; }

/* shop window */
.shop { position: relative; z-index: 2; margin: 7cqw 6cqw 0; border: 3px solid var(--edge); background: var(--brick-deep); padding: 0 4cqw 5cqw; }
.awn { height: 15cqw; margin: 0 -7cqw 4cqw; background: repeating-linear-gradient(90deg, var(--brick) 0 8cqw, var(--paper) 8cqw 16cqw); border: 3px solid var(--edge); transform-origin: top; clip-path: polygon(4% 0, 96% 0, 100% 100%, 0 100%); }
.glass { min-height: 58cqw; display: grid; place-items: center; padding: 4cqw; background: linear-gradient(120deg, #ffe9ae 0 42%, #fff4d2 42% 52%, #ffe9ae 52%); border: 1.4cqw solid var(--paper); outline: 3px solid var(--edge); }
.tag { max-width: 100%; padding: 4cqw; background: var(--paper); color: var(--ink); border: 2px solid var(--edge); box-shadow: 1cqw 1cqw 0 rgba(0,0,0,.3); font-family: var(--hand); line-height: 1.05; text-align: center; rotate: -3deg; overflow-wrap: anywhere; }

/* receipt */
.slot { position: relative; z-index: 3; margin: 5cqw 8cqw 0; height: 5cqw; background: var(--edge); border: 1cqw solid #a79f86; }
.printer { position: relative; z-index: 2; margin: -2.5cqw 12cqw 0; overflow: hidden; height: 104cqw; }
.receipt { background: #fff; color: var(--ink); padding: 5cqw 5cqw 4cqw; font: 700 4.5cqw/1.15 var(--mono); clip-path: polygon(0 0, 100% 0, 100% 97%, 95% 100%, 90% 97%, 85% 100%, 80% 97%, 75% 100%, 70% 97%, 65% 100%, 60% 97%, 55% 100%, 50% 97%, 45% 100%, 40% 97%, 35% 100%, 30% 97%, 25% 100%, 20% 97%, 15% 100%, 10% 97%, 5% 100%, 0 97%); }
.rh { font: 900 9.5cqw/1 var(--block); text-align: center; }
.rs { font-size: 3.7cqw; text-align: center; padding: .8cqw 0 1.6cqw; overflow-wrap: anywhere; }
.rr { display: flex; justify-content: space-between; padding: .9cqw 0; }
.rr.tot { margin-top: 1.6cqw; padding: 2.2cqw 0 1cqw; border-top: 2px dashed var(--ink); font: 900 7.4cqw/1 var(--block); }
.bar { height: 8cqw; margin: .6cqw 0 2.4cqw; background: repeating-linear-gradient(90deg, var(--ink) 0 .7cqw, #fff .7cqw 1.5cqw, var(--ink) 1.5cqw 3cqw, #fff 3cqw 3.6cqw); }

/* first words */
.say1 { padding: 5cqw 4cqw 3cqw; font: 700 4.4cqw/1 var(--mono); color: var(--muted); }
.ink { padding: 0 4cqw; }
.by { position: absolute; right: 7cqw; bottom: 6cqw; font: 400 10cqw/1 var(--hand); color: var(--brick); }

/* searchlights */
.beam { position: absolute; z-index: 1; bottom: -4%; width: 34cqw; height: 165cqw; transform-origin: 50% 100%; background: linear-gradient(to top, rgba(240,201,95,.75), rgba(240,201,95,.05) 85%); clip-path: polygon(46% 100%, 54% 100%, 100% 0, 0 0); }
.beam.a { left: 4%; rotate: 19deg; }
.beam.b { right: 4%; rotate: -19deg; }

/* across the street */
.house { position: absolute; z-index: 1; bottom: 0; width: 33%; height: 62%; background: var(--brick-deep); border: 3px solid var(--edge); border-bottom: 0; background-image: repeating-linear-gradient(0deg, transparent 0 3cqw, rgba(0,0,0,.18) 3cqw 3.5cqw); }
.house.l { left: -3px; }
.house.r { right: -3px; background-color: #1f4a5a; }
.house .win { position: absolute; left: 50%; top: 14cqw; width: 21cqw; margin-left: -10.5cqw; background: var(--signal); border: 1.2cqw solid var(--paper); outline: 3px solid var(--edge); box-shadow: 0 0 8cqw rgba(240,201,95,.7); }
.house .win canvas { display: block; width: 100%; image-rendering: pixelated; }
.house em { position: absolute; left: 0; right: 0; top: 41cqw; font: 900 5cqw/1 var(--block); text-align: center; padding: 0 1cqw; overflow-wrap: anywhere; font-style: normal; text-shadow: .4cqw .4cqw 0 var(--edge); }
.wash { position: absolute; z-index: 2; left: 28%; right: 28%; bottom: 29%; height: 30cqw; }
.wash svg { position: absolute; inset: 0; width: 100%; height: 40%; overflow: visible; }
.shirt { position: absolute; top: 5cqw; padding: 2.6cqw 2.6cqw 3cqw; background: var(--paper); color: var(--ink); border: 2px solid var(--edge); font: 900 5.4cqw/1 var(--block); transform-origin: 50% -1cqw; white-space: nowrap; }
.shirt::before { content: ""; position: absolute; left: 50%; top: -2.4cqw; width: 1.8cqw; height: 4.4cqw; margin-left: -.9cqw; background: var(--signal); border: 1.5px solid var(--edge); }

/* elevator */
.lift { position: relative; z-index: 2; margin: 5cqw 6cqw 0; height: 76cqw; border: 1.6cqw solid #a79f86; outline: 3px solid var(--edge); background: #0c1a24; overflow: hidden; display: grid; place-items: center; }
.neon { padding: 4cqw; text-align: center; font: 900 13cqw/.92 var(--block); text-transform: uppercase; letter-spacing: -.02em; color: #ffe9a8; text-shadow: 0 0 2cqw #f0c95f, 0 0 6cqw #e98a3c, 0 0 12cqw #ad3f25; overflow-wrap: anywhere; }
.door { position: absolute; top: 0; bottom: 0; width: 50%; background: linear-gradient(90deg, #6d7873, #b9c2bd 50%, #7c8782); border: 2px solid var(--edge); }
.door.a { left: 0; transform: translateX(-88%); }
.door.b { right: 0; transform: translateX(88%); }
.floor { position: relative; z-index: 2; margin: 3cqw auto 0; width: max-content; padding: 1.2cqw 4cqw; background: var(--edge); color: var(--signal); font: 700 5cqw/1 var(--mono); border: 2px solid #a79f86; }

/* paper side: stamp and postmark */
.top { display: flex; justify-content: flex-end; }
.stamp { width: 25cqw; padding: 2cqw; background: #fff; border: 2px dashed #b9b29a; box-shadow: .6cqw .6cqw 0 rgba(0,0,0,.25); }
.stamp canvas { display: block; width: 100%; image-rendering: pixelated; background: var(--sky); }
.stamp b { display: block; padding-top: 1.2cqw; text-align: center; font: 700 3.1cqw/1 var(--mono); color: var(--ink); }
.pm { position: relative; z-index: 2; width: 28cqw; height: 28cqw; margin-right: -8cqw; border: 1cqw solid var(--ink); border-radius: 50%; display: grid; place-content: center; text-align: center; font: 700 3.3cqw/1.25 var(--mono); rotate: -14deg; opacity: .82; color: var(--ink); }
.pm::before { content: ""; position: absolute; inset: 1.6cqw; border: .4cqw solid; border-radius: 50%; }
.pm b { font: 900 6cqw/1 var(--block); }
.pm::after { content: ""; position: absolute; left: 100%; top: 30%; width: 20cqw; height: 9cqw; background: repeating-linear-gradient(0deg, var(--ink) 0 .7cqw, transparent .7cqw 3cqw); }
.note { overflow-wrap: break-word; font: 400 10.5cqw/1.05 var(--hand); color: var(--ink); }

/* the type: arrives face down, then turns over. Firefox and Safari draw the back's postmark
   over the front unless each side keeps its own layers. */
.turn .side { isolation: isolate; }
.turn .side.front { transform: rotateY(180deg); }
.ask { position: absolute; left: 8cqw; right: 8cqw; top: 62cqw; font-size: 15cqw; }
.big { font: 900 23cqw/.82 var(--block); text-transform: uppercase; letter-spacing: -.045em; color: var(--signal); text-shadow: 1cqw 1cqw 0 var(--edge); }
.bit { position: absolute; z-index: 3; width: 2.4cqw; height: 2.4cqw; left: 50%; top: 42%; opacity: 0; }

/* the one you send */
.share { display: grid; grid-template-rows: 1fr auto; gap: 2.6cqw; height: 100%; }
.facts { position: relative; z-index: 2; margin: 3.5cqw 5cqw 0; display: grid; gap: 1.6cqw; }
.facts div { display: grid; grid-template-columns: 18cqw minmax(0,1fr); align-items: baseline; gap: 2cqw; padding: 1.5cqw 2.4cqw; background: rgba(6,16,28,.82); }
.facts span { font: 700 3.5cqw/1 var(--mono); color: var(--sky); }
.facts b { font: 900 6cqw/1 var(--block); letter-spacing: -.02em; overflow-wrap: anywhere; }
.corner { position: absolute; z-index: 3; right: 2.4cqw; top: 2.4cqw; display: flex; }
.corner .stamp { width: 17cqw; padding: 1.3cqw; border-width: 1.5px; }
.corner .stamp b { font-size: 2.3cqw; padding-top: .8cqw; }
.corner .pm { width: 18cqw; height: 18cqw; margin-right: -5cqw; font-size: 2.2cqw; color: var(--paper); border-color: var(--paper); border-width: .7cqw; opacity: 1; background: rgba(6,30,23,.6); }
.corner .pm b { font-size: 4cqw; }
.corner .pm::after { display: none; }
.acts { display: grid; grid-template-columns: 1fr 1fr; gap: 2cqw; }
.acts .btn { padding: 3cqw 1cqw; font-size: 4.6cqw; box-shadow: none; }
.acts .btn:first-child { background: var(--brick); color: #fff; }
.acts .btn:first-child:nth-last-child(3) { grid-column: 1/-1; }
.acts .btn:first-child:hover { background: #c4502f; }
.give { padding: 0 3cqw; }
.give .note { padding: 7cqw 0 4cqw; }
.give input { width: 100%; padding: 2cqw 0; border: 0; border-bottom: 3px solid var(--ink); background: none; color: var(--ink); font: 400 11cqw/1.1 var(--hand); border-radius: 0; }
.give .btn { width: 100%; margin-top: 5cqw; padding: 4cqw; font-size: 6cqw; }
.nah { display: block; width: 100%; margin: 3cqw 0 0; padding: 3cqw; border: 3px solid var(--edge); background: none; color: var(--ink); font: 900 5.4cqw/1 var(--block); text-transform: uppercase; }
.nah:hover { background: var(--paper-2); }
.acts.end { position: absolute; z-index: 3; left: 6cqw; right: 6cqw; bottom: 16cqw; gap: 3cqw; }
.acts.end .btn { padding: 4.4cqw 1cqw; font-size: 5.6cqw; box-shadow: 1.2cqw 1.2cqw 0 rgba(0,0,0,.5); }

/* the picture you send */
#sheet { position: fixed; inset: 0; z-index: 10; overflow: auto; display: grid; place-items: safe center; padding: 14px; background: rgba(3,8,15,.91); }
.sheetin { display: grid; gap: 14px; justify-items: center; width: min(100%, 420px); }
.sheetin img { display: block; height: min(66dvh, 600px); width: auto; max-width: 100%; object-fit: contain; border: 3px solid var(--edge); box-shadow: 9px 9px 0 rgba(0,0,0,.5); }
.sheetin .acts { width: 100%; gap: 10px; }
.sheetin .acts .btn { padding: 13px 8px; font-size: 17px; }
.box { position: absolute; left: 50%; bottom: 0; width: 150px; margin-left: -75px; image-rendering: pixelated; z-index: 3; }
#toast { position: fixed; z-index: 11; left: 50%; bottom: 84px; translate: -50% 0; width: max-content; max-width: calc(100% - 32px); padding: 10px 14px; background: var(--signal); color: var(--ink); border: 3px solid var(--edge); }
#sheet:not([hidden]) ~ #toast { top: 28px; bottom: auto; }

/* motion */
@media (prefers-reduced-motion: no-preference) {
  .card.in { animation: deal .75s var(--out) both; }
  .card.in.rev { animation-name: dealback; }
  .card.gone { animation: toss .5s ease-in both; pointer-events: none; }
  .card.gone.rev { animation-name: tossback; }
  .in .pop { animation: pop .55s var(--slam) both; animation-delay: calc(.45s + var(--i, 0) * .13s); }
  .in .rise { animation: rise .6s var(--out) both; animation-delay: calc(.5s + var(--i, 0) * .13s); }
  .ll span { animation: drop .6s var(--slam) both; animation-delay: calc(.35s + var(--i) * .07s); }
  .in .sg { animation: hang .9s var(--slam) both; animation-delay: calc(.5s + var(--i) * .17s); transform-origin: 50% 50%; }
  .in .bz { animation: rise .5s var(--out) both; animation-delay: calc(.45s + var(--i) * .16s); }
  .in .bz i { background: #3a4741; animation: lit .3s steps(2) both; animation-delay: calc(.75s + var(--i) * .16s); }
  .roll div { animation: roll 1.7s cubic-bezier(.12, .8, .2, 1) both; animation-delay: calc(.35s + var(--i) * .2s); }
  .rays { animation: spin 60s linear infinite; }
  .beam.a { animation: sweep 5s ease-in-out infinite alternate; }
  .beam.b { animation: sweep 6.5s ease-in-out infinite alternate-reverse; }
  .in .house.l { animation: fromleft .7s var(--out) .3s both; }
  .in .house.r { animation: fromright .7s var(--out) .45s both; }
  .shirt { animation: sway 2.6s ease-in-out infinite alternate; animation-delay: calc(var(--i) * -.9s); }
  .in .wash { animation: pop .6s var(--slam) 1s both; }
  .in .door.a { animation: opena 1.1s cubic-bezier(.7, 0, .2, 1) .8s both; }
  .in .door.b { animation: openb 1.1s cubic-bezier(.7, 0, .2, 1) .8s both; }
  .in .neon { animation: flick 1.4s linear 1.5s both; }
  .in .stamp { animation: slam .45s var(--slam) .55s both; }
  .in .pm { animation: slam .38s var(--slam) .95s both; }
  .turn.in { animation: deal .75s var(--out) both, turn .85s cubic-bezier(.6, 0, .2, 1) 1.9s both; }
  .turn .bit { animation: burst 1.5s var(--out) 2.35s both; }
  .turn.in .late { animation: pop .6s var(--slam) both; animation-delay: calc(2.45s + var(--i, 0) * .16s); }
  .in .ink span { animation: ink .01s linear both; animation-delay: calc(1.3s + var(--i) * 26ms); }
  .in .by { animation: pop .5s var(--slam) 1s both; }
  .in .road { animation: fromup .7s var(--out) .4s both; }
  .in .awn { animation: unroll .6s var(--out) .6s both; }
  .in .tag { animation: pop .6s var(--slam) 1.1s both; }
  .in .receipt { animation: print 2.6s steps(26) .6s both; }
  .in .month { animation: pop .5s var(--slam) .6s both; }
  .fly { animation: fly 1.4s cubic-bezier(.5, -.2, .8, .6) both; }
  .box { animation: up .5s var(--slam) both; }
}
.turn { transform: rotateY(180deg) rotate(1.5deg); }
@keyframes deal { from { transform: translate(130%, 30%) rotate(32deg); } }
@keyframes dealback { from { transform: translate(-130%, 20%) rotate(-28deg); } }
@keyframes toss { to { transform: translate(-150%, -12%) rotate(-26deg); } }
@keyframes tossback { to { transform: translate(150%, 10%) rotate(24deg); } }
@keyframes pop { from { opacity: 0; transform: scale(.4); } }
@keyframes rise { from { opacity: 0; transform: translateY(9cqw); } }
@keyframes drop { from { opacity: 0; transform: translateY(-60cqw) rotate(-20deg); } }
@keyframes hang { 0% { opacity: 0; transform: rotateX(-100deg) rotate(9deg); } 60% { opacity: 1; transform: rotate(-3deg); } }
@keyframes lit { to { background: var(--signal); box-shadow: 0 0 4cqw var(--signal); } }
@keyframes roll { from { transform: translateY(0); } }
@keyframes spin { to { transform: rotate(360deg); } }
@keyframes sweep { from { transform: rotate(-24deg); } to { transform: rotate(18deg); } }
@keyframes fromleft { from { transform: translateX(-100%); } }
@keyframes fromright { from { transform: translateX(100%); } }
@keyframes sway { from { rotate: -5deg; } to { rotate: 5deg; } }
@keyframes opena { from { transform: none; } }
@keyframes openb { from { transform: none; } }
@keyframes flick { 0%, 12%, 17%, 30%, 36% { opacity: .08; } 14%, 24%, 33%, 48%, 100% { opacity: 1; } 52% { opacity: .35; } }
@keyframes slam { from { opacity: 0; transform: scale(3.2) rotate(22deg); } }
@keyframes turn { from { transform: none; } to { transform: rotateY(180deg) rotate(1.5deg); } }
@keyframes burst { from { transform: none; opacity: 1; } 70% { opacity: 1; } to { transform: translate(var(--x), var(--y)) rotate(540deg); opacity: 0; } }
@keyframes ink { from { opacity: 0; } }
@keyframes fromup { from { transform: translateY(100%); } }
@keyframes unroll { from { transform: scaleY(0); } }
@keyframes print { from { transform: translateY(-100%); } }
@keyframes up { from { transform: translateY(110%); } }
@keyframes fly { 45% { transform: translateY(-14%) scale(.82) rotate(-4deg); } to { transform: translateY(60%) scale(.05) rotate(20deg); } }
`
