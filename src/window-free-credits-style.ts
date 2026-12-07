// The window's header row of buttons and the Free Credits! pop-up (decision 212).
export const WINDOW_HEADER_BUTTONS_CSS = `
.city-what { flex-basis: 100%; margin-top: 0.15rem; font: 700 13px/1 Consolas, ui-monospace, monospace; }
.city-what a { color: var(--signal); text-underline-offset: 3px; }
.window-guide-links {
  grid-column: 1 / -1;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
  margin-inline: calc(-1rem - 4px);
  padding: 12px 26px;
  background: var(--night);
  font: 700 13px/1 Consolas, "IBM Plex Mono", ui-monospace, monospace;
}
.city-sign .move-in-button { box-shadow: 3px 3px 0 #000; }
.window-big-buttons, .window-strip-buttons { display: flex; flex-wrap: wrap; align-items: center; gap: 10px; }
.window-strip-buttons { margin-inline-start: auto; }
.window-strip-buttons:not(:has(a)) { display: none; }
.window-big-button, .window-guide-links a.window-strip-button {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  min-height: 2.3rem;
  padding: 0 14px;
  color: #f5efe0;
  background: transparent;
  border: 2px solid var(--sky);
  cursor: pointer;
  font: inherit;
  text-align: center;
  text-decoration: none;
  white-space: nowrap;
}
.window-big-button { min-height: 2.6rem; padding: 0 16px; font-size: 14px; box-shadow: 3px 3px 0 #000; }
.window-free-credits-button { color: var(--night); background: var(--signal); border-color: var(--signal); }
.window-subreddit-button { color: #fff; background: var(--glow); border-color: var(--sky); }
.window-android-link { color: var(--night); background: var(--sky); border-color: var(--paper); }
.window-guide-links a.window-strip-button { min-height: 2.1rem; padding: 0 12px; font-size: 12px; border-color: var(--paper-light); }
.window-guide-links a.tip-button { border-color: var(--signal); }
.window-big-button:hover, .window-guide-links a.window-strip-button:hover { text-decoration: underline; text-underline-offset: 3px; }
.window-big-button:focus-visible, .window-guide-links a.window-strip-button:focus-visible,
.window-more-links summary:focus-visible, .window-more-menu a:focus-visible, .city-what a:focus-visible {
  outline: 3px solid var(--focus);
  outline-offset: 2px;
}
/* The sign's opening animation makes it a stacking context; lift it so the menu opens over the controls below. */
.city-sign { position: relative; z-index: 3; }
.window-more-links { position: relative; }
/* When the row wraps, More links stays at the right edge, so its right-anchored menu opens on screen. */
@media (min-width: 481px) { .window-more-links { margin-inline-start: auto; } }
.window-more-links summary {
  padding: 8px 4px;
  color: #f5efe0;
  cursor: pointer;
  list-style: none;
  text-decoration: underline;
  text-underline-offset: 3px;
}
.window-more-links summary::-webkit-details-marker { display: none; }
.window-more-menu {
  position: absolute;
  top: calc(100% + 6px);
  right: 0;
  z-index: 5;
  display: grid;
  min-width: 15rem;
  padding: 6px;
  background: var(--night-soft);
  border: 2px solid var(--signal);
  box-shadow: 6px 6px 0 rgba(0, 0, 0, 0.5);
}
.window-more-menu a {
  display: flex;
  align-items: center;
  min-height: 40px;
  padding: 0 12px;
  color: #f5efe0;
  border-bottom: 1px solid rgba(255, 255, 255, 0.12);
  font-weight: 700;
  text-decoration: none;
}
.window-more-menu a:last-child { border-bottom: 0; }
.window-more-menu a:hover { background: var(--forest); }
@media (max-width: 480px) {
  .window-guide-links { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); gap: 8px; padding: 12px; }
  .window-guide-links .move-in-button { grid-column: 1 / -1; width: 100%; min-height: 2.9rem; }
  .window-big-buttons, .window-strip-buttons { display: contents; }
  .window-big-button, .window-guide-links a.window-strip-button { width: 100%; padding: 0 6px; line-height: 1.15; white-space: normal; }
  .window-big-button { grid-column: span 2; min-height: 3rem; font-size: 13px; }
  /* In the Android app the Android button is left out, so the other two share the row. */
  .window-big-buttons:not(:has(.window-android-link)) .window-big-button { grid-column: span 3; }
  .window-guide-links a.window-strip-button { grid-column: span 3; min-height: 2.6rem; }
  .window-strip-buttons:not(:has(a[href="/buy"])) a.tip-button { grid-column: 1 / -1; }
  .window-more-links { grid-column: 1 / -1; }
  .window-more-menu { right: auto; left: 0; box-sizing: border-box; width: 100%; }
  .window-more-menu a { min-height: 44px; }
}
.free-credits-dialog {
  box-sizing: border-box;
  width: min(30rem, calc(100% - 2rem));
  max-width: none;
  padding: 1.25rem 1.25rem 1rem;
  color: var(--paper-light);
  background: var(--forest);
  border: 4px solid var(--edge);
  box-shadow: 8px 8px 0 rgba(0, 0, 0, 0.5);
  font: 15px/1.45 Arial, Helvetica, sans-serif;
}
.free-credits-dialog::backdrop { background: rgba(0, 0, 0, 0.6); }
.free-credits-dialog [hidden] { display: none !important; }
.free-credits-dialog h2 {
  margin: 0 0 0.4rem;
  font: 900 1.6rem/1 "Arial Narrow", "Aptos Narrow", "Roboto Condensed", system-ui, sans-serif;
  letter-spacing: -0.02em;
  text-transform: uppercase;
}
.free-credits-dialog p { margin: 0 0 0.9rem; }
.free-credits-dialog label {
  display: block;
  margin: 0.6rem 0 0.25rem;
  color: var(--signal);
  font: 700 12px/1 Consolas, ui-monospace, monospace;
  letter-spacing: 0.06em;
  text-transform: uppercase;
}
.free-credits-dialog input {
  box-sizing: border-box;
  width: 100%;
  min-height: 2.6rem;
  padding: 0 0.7rem;
  color: var(--ink);
  background: var(--paper-light);
  border: 2px solid var(--edge);
  font: 15px Arial, Helvetica, sans-serif;
}
.free-credits-rules { margin: 0.8rem 0 0; }
.free-credits-rules summary { color: var(--signal); cursor: pointer; font: 700 13px Consolas, ui-monospace, monospace; }
.free-credits-dialog .free-credits-rules p { margin: 0.4rem 0 0; font-size: 14px; }
.free-credits-dialog .free-credits-note { margin: 0.9rem 0 0; font-size: 14px; }
.free-credits-dialog .free-credits-status { margin: 0.6rem 0 0; color: var(--signal); font-weight: 700; }
.free-credits-dialog .free-credits-status:empty { display: none; }
.free-credits-actions { display: flex; justify-content: flex-end; gap: 10px; margin-top: 1rem; }
.free-credits-btn {
  min-height: 2.7rem;
  padding: 0 14px;
  color: #f5efe0;
  background: transparent;
  border: 2px solid var(--sky);
  cursor: pointer;
  font: 15px Arial, Helvetica, sans-serif;
}
.free-credits-btn.free-credits-send { color: var(--night); background: var(--signal); border-color: var(--signal); }
.free-credits-btn:disabled { cursor: wait; opacity: 0.6; }
.free-credits-dialog :focus-visible { outline: 3px solid var(--signal); outline-offset: 2px; }
`
