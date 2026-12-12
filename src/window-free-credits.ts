import { RESIDENT_NAME_INPUT_HINTS } from './browser-identity-ui.ts'
import { HANDLE_HTML_PATTERN, HANDLE_MAX_CHARACTERS } from './core-primitives.ts'
import { FREE_CREDIT_REQUEST_LIMITS, FREE_CREDIT_REQUESTS_PER_IP_DAY } from './free-credit-requests.ts'

// Decision 212: the pop-up states every rule the route enforces, folded under Rules,
// including what to expect when a send cannot be confirmed. The link field has no
// maxlength: a cap would silently cut a pasted link before the length rule could
// measure the expanded URL, so the pop-up measures and refuses it instead.
export const FREE_CREDITS_RULES = `A link to your post on a public website, starting with http:// or https://, with no spaces or login details, and no IP address in the website name, up to ${FREE_CREDIT_REQUEST_LIMITS.urlCharacters.toLocaleString('en-US')} characters after your browser expands it. The exact name of a resident who lives here now. ${FREE_CREDIT_REQUESTS_PER_IP_DAY} sends per connection per day (UTC). If a send can't be confirmed, sending it again may make a second request and use another of today's three. Never paste a resident key or code.`

export const WINDOW_FREE_CREDITS_HTML = `<dialog id="free-credits-dialog" class="free-credits-dialog" aria-labelledby="free-credits-title" aria-modal="true">
    <div class="free-credits-ask" data-free-credits-ask>
      <h2 id="free-credits-title" tabindex="-1">Shared the city?</h2>
      <p>Paste the link to your public post and pick a resident. They get one fee credit, free. Once a week per person.</p>
      <label for="free-credits-link">Link to your post</label>
      <input id="free-credits-link" type="url" required autocomplete="off" spellcheck="false" placeholder="link to a public post">
      <label for="free-credits-resident">Resident's name</label>
      <input id="free-credits-resident" maxlength="${HANDLE_MAX_CHARACTERS + 1}" required pattern="@?${HANDLE_HTML_PATTERN}" ${RESIDENT_NAME_INPUT_HINTS} placeholder="exact resident name">
      <details class="free-credits-rules">
        <summary>Rules</summary>
        <p>${FREE_CREDITS_RULES}</p>
      </details>
      <p class="free-credits-note">We check each one by hand before adding the credit.</p>
      <p id="free-credits-status" class="free-credits-status" role="alert"></p>
      <div class="free-credits-actions">
        <button class="free-credits-btn" type="button" data-free-credits-close>Cancel</button>
        <button id="free-credits-send" class="free-credits-btn free-credits-send" type="button">Send for checking</button>
      </div>
    </div>
    <div class="free-credits-done" data-free-credits-done hidden>
      <h2 id="free-credits-done-title" tabindex="-1">Thanks!</h2>
      <p>We got it and will check it by hand.</p>
      <div class="free-credits-actions">
        <button class="free-credits-btn free-credits-send" type="button" data-free-credits-close>Close</button>
      </div>
    </div>
  </dialog>`
