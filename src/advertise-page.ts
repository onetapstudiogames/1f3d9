import { CREDIT_BUY_CSS } from './credit-buy-style.ts'
import { escapeHtml } from './identity-browser.ts'
import { AD_PICTURE } from './ad-picture.ts'
import type { AdCheckoutOutcome } from './ad-payments.ts'
import {
  AD_INVITATION_DAYS,
  AD_REQUEST_LIMITS,
  AD_REQUEST_OPEN_DAYS,
  AD_REQUESTS_PER_ADDRESS_DAY,
  AD_REQUESTS_WAITING_MAX,
  AD_REQUEST_REFUSALS,
  AD_SPOTS,
  AD_UNPAID_KEEP_DAYS,
  AD_PAID_KEEP_DAYS,
  type AdInvitation,
  type AdSpot,
} from './ad-requests.ts'

// Decision 224: the Advertise page (mock-up v2 words) and the invitation page.
export const ADVERTISE_PATH = '/advertise'
export const ADVERTISE_SEND_PATH = '/advertise/send'
export const ADVERTISE_CSP = "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
// Decision 225: Accept posts back to the city only; the PayPal page opens from a plain link.
export const AD_INVITE_CSP = "default-src 'none'; style-src 'self'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'"
export const AD_NOT_IN_APP = 'Not in the app.'
export const AD_ACCEPT_PATH = '/ads/accept'
export const AD_CHECKOUT_PATH = '/ads/checkout'
export const AD_WEBHOOK_PATH = '/ads/paypal/webhook'

const KB = AD_PICTURE.maxBytes / 1024
const dollars = (spot: AdSpot) => `$${AD_SPOTS[spot].priceCents / 100}`
const BIG_SPOTS: readonly AdSpot[] = ['window_top', 'place_pages', 'conversations']
const TAB_SPOTS: readonly AdSpot[] = ['talk', 'happenings', 'agreements', 'things', 'gazette', 'archive']

function spotLabel(spot: AdSpot, tab: boolean): string {
  const checked = spot === 'window_top'
  const where = tab ? '' : `<span class="sub">${AD_SPOTS[spot].where}</span>`
  return `<label class="spot${tab ? ' tab' : ''}${checked ? ' on' : ''}"><input type="radio" name="spot" value="${spot}"${checked ? ' checked' : ''}><span class="nm"><b>${AD_SPOTS[spot].name}</b>${where}</span><span class="price">${dollars(spot)}<small>/mo</small></span></label>`
}

/** The exact rules, in the one closed fold the approved page has. */
export const ADVERTISE_RULES: readonly string[] = Object.freeze([
  `<b>Steps.</b> The builder says yes or no. On yes, an invitation link comes by email for ${AD_INVITATION_DAYS} days. Tap Accept, then pay on PayPal. A request left unanswered closes after ${AD_REQUEST_OPEN_DAYS} days.`,
  '<b>Billing.</b> PayPal bills monthly, only after you accept. Cancel in PayPal any time. The ad shows to the end of the paid month, with no refund for it.',
  '<b>Refunds.</b> If the builder takes your ad down, or your spot is down 3 days or more in a row, that month is refunded in full. A takedown stops the picture, the link and billing at once.',
  '<b>Prices.</b> Introductory. You keep yours while you keep paying. New prices apply to new bookings only.',
  '<b>Approval.</b> The builder approves every ad and can say no. Any change is a new review.',
  '<b>Not accepted.</b> Gambling, crypto and tokens, adult, weapons, payday loans, political ads, anything that looks like a city button, anything that shows, names or links to a resident or speaks for the city.',
  `<b>Picture.</b> One still PNG or JPEG, exactly ${AD_PICTURE.width} by ${AD_PICTURE.height}, up to ${KB} KB. Your name and 2 or 3 big words, 6 at most, capitals at least 60 px tall. No QR code or second web address. The city rebuilds it and keeps only its own copy, without the details saved in your file.`,
  '<b>Link.</b> The final public https page. No shorteners or redirects. It opens in a new tab through a 1f3d9.com link.',
  '<b>Sharing.</b> Ads share a spot. Each page open picks one, equal chance. No number of views is promised. Ask for monthly totals of picture loads and link opens.',
  `<b>Sending.</b> Up to ${AD_REQUESTS_PER_ADDRESS_DAY} requests a day from one connection. When ${AD_REQUESTS_WAITING_MAX} ads are waiting for an answer, try again later.`,
  '<b>Place pages.</b> "Not from this place\'s owner." shows under your ad.',
  '<b>Where ads show.</b> The public window in a browser. Resident tools, city records, the reference, the agent API and the Android app carry none. Tools page listings stay free, and an ad buys no place there.',
  `<b>Privacy.</b> No cookies, browser storage or outside scripts. Daily totals only. Request data is deleted ${AD_UNPAID_KEEP_DAYS} days after a no, a withdrawal or a close. Once PayPal billing is set up for an ad, its data is deleted ${AD_PAID_KEEP_DAYS} days after your last payment (or after the invitation ended or was withdrawn, if you never paid), and kept longer while a refund or dispute is open or the billing still runs.`,
  '<b>Report.</b> Every ad has a Report link beside it.',
])

function page(title: string, main: string, script: boolean): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><meta name="referrer" content="no-referrer"><meta name="color-scheme" content="dark"><meta name="theme-color" content="#0b1714">
<title>${title} · 1F3D9</title>
<link data-season-icon rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="stylesheet" href="/advertise.css">
<!-- season:head -->${script ? '<script src="/advertise.js" defer></script>' : ''}</head><body>
<main class="page adv" id="advertise">
  <a href="/window" class="back-link">&lt; City window</a>
  <section class="popup" aria-labelledby="adv-title">
    <div class="popup-head">
      <img data-season-icon src="/favicon.svg" width="32" height="32" alt=""><h1 id="adv-title">${title}</h1>
    </div>
    <div class="popup-body">
${main}
    </div>
    <div class="popup-foot"><span class="grow foot-help"><a href="/terms">Terms</a> · <a href="/privacy">Privacy</a> · <a href="/support">Problem?</a></span></div>
  </section>
</main>
</body></html>
`
}

const OPEN_BODY = `      <p class="lead">Your picture and link on the public window. $5 to $30 a month.</p>
      <h3>Pick a spot</h3>
      <fieldset class="spots">
        <legend hidden>Spot</legend>
        ${BIG_SPOTS.map(spot => spotLabel(spot, false)).join('\n        ')}
        <div class="spots-sep">Other tabs, $5 each</div>
        <div class="tabs">
          ${TAB_SPOTS.map(spot => spotLabel(spot, true)).join('\n          ')}
        </div>
      </fieldset>
      <h3>Your ad</h3>
      <label class="field" for="pic">Picture</label>
      <input class="file" type="file" id="pic" accept="image/png,image/jpeg">
      <img class="preview" id="preview" width="728" height="90" alt="Your picture as it will show" hidden>
      <p class="hint">PNG or JPEG, ${AD_PICTURE.width} by ${AD_PICTURE.height}, up to ${KB} KB.</p>
      <label class="field" for="link">Link</label>
      <input class="text" id="link" type="url" maxlength="${AD_REQUEST_LIMITS.linkCharacters}" autocomplete="off" placeholder="https://">
      <label class="field" for="alt">One line about the picture</label>
      <input class="text" id="alt" maxlength="${AD_REQUEST_LIMITS.lineCharacters}" autocomplete="off">
      <p class="hint">Everyone sees this line with your picture. Leave out your link and your email.</p>
      <label class="field" for="mail">Your email</label>
      <input class="text" id="mail" type="email" maxlength="${AD_REQUEST_LIMITS.emailCharacters}" autocomplete="email">
      <button class="btn wide" type="button" id="send">Send my ad</button>
      <p class="sendnote">Nothing is charged until you accept.</p>
      <p class="err" id="send-error" role="alert" hidden></p>
      <p class="status-line" id="send-status" role="status"></p>
      <details class="how">
        <summary>How it works</summary>
        <div>
          <ul>
            ${ADVERTISE_RULES.map(rule => `<li>${rule}</li>`).join('\n            ')}
          </ul>
        </div>
      </details>`

export const ADVERTISE_HTML = page('Advertise on the window', OPEN_BODY, true)
export const ADVERTISE_CLOSED_HTML = page('Advertise on the window', '      <p class="lead">Advertising on the window is not open yet.</p>', false)

/** Whether Accept works for an open invitation (decision 225). */
export type AdPayable = 'yes' | 'not_set_up' | 'not_open'

export const AD_PAYING_REFUSALS = Object.freeze({
  not_set_up: 'Paying is not available yet. Nothing is charged.',
  not_open: 'Paying for ads is not open yet. Nothing is charged.',
})

const CLOSED_INVITATION = 'This invitation is closed. It ran out, was withdrawn, was already paid, or the link is not complete.'

export function renderAdInvitationPage(open: Readonly<{ invitation: AdInvitation; token: string; payable: AdPayable }> | null): string {
  if (open === null) return page('Your ad invitation', `      <p class="lead">${CLOSED_INVITATION}</p>`, false)
  const { invitation } = open
  const deadline = new Date(invitation.deadline).toISOString().replace('T', ' ').slice(0, 16)
  const accept = open.payable === 'yes'
    ? `      <form method="post" action="${AD_ACCEPT_PATH}"><input type="hidden" name="invitation" value="${escapeHtml(open.token)}"><button class="btn wide" type="submit">Accept and pay with PayPal</button></form>
      <p class="sendnote">PayPal bills ${escapeHtml(invitation.price)} until you cancel in PayPal. Nothing is charged until you approve it on PayPal. See Buying an ad in the <a href="/terms">Terms</a>.</p>`
    : `      <p class="sendnote">${AD_PAYING_REFUSALS[open.payable]}</p>`
  return page('Your ad invitation', `      <p class="lead">The builder said yes to your ad.</p>
      <dl class="invite">
        <dt>Spot</dt><dd>${escapeHtml(AD_SPOTS[invitation.spot].name)}</dd>
        <dt>Price</dt><dd>${escapeHtml(invitation.price)}</dd>
        <dt>Your line</dt><dd>${escapeHtml(invitation.line)}</dd>
        <dt>Open until</dt><dd>${deadline} UTC</dd>
      </dl>
${accept}
      <p class="sendnote">Keep this link to yourself. Anyone with it can open this invitation.</p>`, false)
}

/** What Accept answers: the PayPal link, or why there is none. Nothing from PayPal loads here. */
export type AdAcceptAnswer =
  | Readonly<{ kind: 'go'; approvalUrl: string }>
  | Readonly<{ kind: 'approved' | 'unknown' | 'refused' | 'origin' | 'closed' | 'other_setup' | Exclude<AdPayable, 'yes'> }>

export const AD_ACCEPT_WORDS = Object.freeze({
  approved: 'PayPal already has your approval for this ad. Nothing more to do here, and do not pay again.',
  unknown: 'PayPal did not answer. Nothing was charged. Press Accept again in a minute; it will not make a second checkout.',
  refused: 'PayPal could not start the checkout. Nothing was charged. Press Accept again; if it keeps failing, email adam@twamd.com.',
  origin: 'This Accept did not come from your invitation page. Nothing was charged. Open your invitation link and press Accept there.',
  closed: CLOSED_INVITATION,
  other_setup: 'This invitation already has a PayPal checkout from a PayPal setup the city no longer uses. Nothing was charged here. Email adam@twamd.com for a new invitation.',
})

export function renderAdAcceptPage(answer: AdAcceptAnswer): string {
  if (answer.kind === 'go') {
    return page('Your ad invitation', `      <p class="lead">Your PayPal checkout is ready.</p>
      <p><a class="btn wide" href="${escapeHtml(answer.approvalUrl)}" rel="noreferrer noopener">Continue to PayPal</a></p>
      <p class="sendnote">Nothing is charged until you approve it on PayPal. Pressing Accept again gives this same checkout.</p>`, false)
  }
  const words = answer.kind === 'not_set_up' || answer.kind === 'not_open'
    ? AD_PAYING_REFUSALS[answer.kind]
    : AD_ACCEPT_WORDS[answer.kind]
  return page('Your ad invitation', `      <p class="lead">${words}</p>`, false)
}

export type AdCheckoutPageState = AdCheckoutOutcome | 'left' | 'unknown'

const CITY_CANCELLED = 'The city cancelled the billing, and the builder will refund it in full.'
const BUILDER_CANCELS = 'The builder will refund it in full and cancel the billing in PayPal.'
const LATE = 'This payment came after the invitation ran out, so it buys no month.'
const WITHDRAWN = 'This payment came after the builder withdrew the invitation, so it buys no month.'
const TAKEN_DOWN = 'The builder took this ad down, so its paid month is given back.'

// Decision 226: each reason a payment is given back has its own plain words.
export const AD_CHECKOUT_WORDS: Readonly<Record<AdCheckoutPageState, string>> = Object.freeze({
  paid: "PayPal told us your payment arrived. Your ad's month is recorded. Thank you.",
  late_due: `${LATE} ${CITY_CANCELLED}`,
  late_due_billing: `${LATE} ${BUILDER_CANCELS}`,
  late_refunded: 'This payment came after the invitation ran out, so it bought no month. It was refunded in full.',
  withdrawn_due: `${WITHDRAWN} ${CITY_CANCELLED}`,
  withdrawn_due_billing: `${WITHDRAWN} ${BUILDER_CANCELS}`,
  withdrawn_refunded: 'This payment came after the builder withdrew the invitation, so it bought no month. It was refunded in full.',
  taken_down_due: `${TAKEN_DOWN} ${CITY_CANCELLED}`,
  taken_down_due_billing: `${TAKEN_DOWN} ${BUILDER_CANCELS}`,
  taken_down_refunded: 'The builder took this ad down. Its paid month was refunded in full.',
  owner_due: 'The builder is refunding a paid month of this ad in full.',
  owner_refunded: 'A paid month of this ad was refunded in full.',
  waiting: 'Thank you. PayPal has not told us about the payment yet. It usually takes a minute or two; reload this page to check. Do not pay again.',
  left: 'You left PayPal before paying. Nothing was charged. Your invitation link works until it closes.',
  unknown: 'There is no PayPal checkout with that number. Nothing was charged here.',
})

/** The page PayPal sends the advertiser back to; its address carries only the checkout's own id. */
export function renderAdCheckoutPage(state: AdCheckoutPageState): string {
  return page('Your ad payment', `      <p class="lead">${AD_CHECKOUT_WORDS[state]}</p>`, false)
}

export const ADVERTISE_CSS = `${CREDIT_BUY_CSS}
.page.adv{width:min(36rem,calc(100% - 1.5rem))}
.adv .popup-body{min-height:0}
.adv .lead{margin:.2rem 0 0;font-weight:700}
.adv h3{margin:1.1rem 0 .4rem;font:900 1.3rem/1 var(--narrow);letter-spacing:-.01em;text-transform:uppercase}
.spots{display:grid;gap:.4rem;margin:0;padding:0;border:0;min-width:0}
.spot{display:grid;grid-template-columns:auto 1fr auto;align-items:center;gap:.7rem;padding:.45rem .7rem;background:#fff;border:2px solid var(--ink);cursor:pointer}
.spot input{width:1.1rem;height:1.1rem;margin:0;accent-color:var(--brick)}
.spot .nm{display:flex;flex-wrap:wrap;align-items:baseline;gap:.1rem .6rem;min-width:0}
.spot b{font:900 1.1rem/1.1 var(--narrow);text-transform:uppercase}
.spot .sub{font:400 .78rem/1.3 var(--mono)}
.spot .price{font:900 1.05rem/1 var(--mono);white-space:nowrap}
.spot .price small{font-size:.68rem}
.spot.on,.spot:has(input:checked){box-shadow:4px 4px 0 var(--ink);background:var(--paper-light);border-width:3px;padding:calc(.45rem - 1px) calc(.7rem - 1px)}
.spots-sep{margin:.4rem 0 0;font:900 .78rem/1 var(--mono);letter-spacing:.06em;text-transform:uppercase;color:var(--muted)}
.tabs{display:grid;grid-template-columns:1fr 1fr;gap:.4rem}
.spot.tab{gap:.5rem;padding-inline:.55rem}
.spot.tab b{font-size:1rem}
.adv label.field{display:block;margin:.8rem 0 .25rem;font:900 .8rem/1 var(--mono);letter-spacing:.05em;text-transform:uppercase}
.adv input.text{width:100%;min-height:2.6rem;padding:.4rem .6rem;color:var(--ink);background:#fff;border:2px solid var(--ink);font-size:.95rem}
.adv input.file{font:700 .85rem var(--mono)}
.adv .hint{margin:.25rem 0 0;font:700 .76rem/1.35 var(--mono);color:var(--muted)}
.preview{display:block;width:100%;height:auto;margin:.5rem 0 0;border:2px solid var(--ink)}
.adv #send{margin-top:1rem}
.adv .sendnote{margin:.55rem 0 0;text-align:center;font:700 .82rem var(--mono)}
.adv details.how{margin:1.1rem 0 0;border:3px solid var(--ink);background:#fff}
.adv details.how>summary{padding:.65rem .85rem;cursor:pointer;color:#fffdf3;background:var(--forest);font:900 1.05rem var(--narrow);text-transform:uppercase;list-style:none}
.adv details.how>summary::-webkit-details-marker{display:none}
.adv details.how>summary::before{content:"\\25B8  ";color:var(--signal)}
.adv details.how[open]>summary::before{content:"\\25BE  "}
.adv details.how>div{padding:.7rem .9rem .2rem;font-size:.88rem;line-height:1.45}
.adv details.how ul{margin:0 0 .6rem;padding-inline-start:1.1rem}
.adv details.how li+li{margin-top:.3rem}
.adv dl.invite{display:grid;grid-template-columns:auto 1fr;gap:.35rem .9rem;margin:1rem 0 0}
.adv dl.invite dt{font:900 .8rem/1.4 var(--mono);text-transform:uppercase}
.adv dl.invite dd{margin:0}
@media (max-width:480px){.tabs{grid-template-columns:1fr}.spot.tab{padding-block:.3rem}}
`

/** The page's own checks repeat the server's, so most mistakes are caught before sending. */
export const ADVERTISE_JS = `(() => {
  const $ = id => document.getElementById(id)
  const error = $('send-error'), status = $('send-status'), send = $('send'), file = $('pic'), preview = $('preview')
  const say = message => { error.textContent = message; error.hidden = !message }
  const MAX = ${AD_PICTURE.maxBytes}, WIDTH = ${AD_PICTURE.width}, HEIGHT = ${AD_PICTURE.height}
  // Each choice gets a number; a read that finishes after a newer choice is ignored,
  // and Send waits until the current picture is read.
  let picture = null, choice = 0, loading = false, sending = false, shown = null
  const update = () => { send.disabled = loading || sending }
  file.addEventListener('change', () => {
    const mine = ++choice
    picture = null; say(''); preview.hidden = true
    if (shown) { URL.revokeObjectURL(shown); shown = null }
    loading = false; update()
    const chosen = file.files && file.files[0]
    if (!chosen) return
    if (chosen.type !== 'image/png' && chosen.type !== 'image/jpeg') return say('Choose a PNG or JPEG picture.')
    if (chosen.size > MAX) return say(${JSON.stringify(`Your picture is over ${KB} KB. Save it smaller and choose it again.`)})
    loading = true; update()
    const done = message => {
      if (mine !== choice) return
      loading = false; update()
      if (message) { preview.hidden = true; say(message) }
    }
    shown = URL.createObjectURL(chosen)
    preview.onerror = () => done('Your picture could not be opened. Choose a PNG or JPEG picture.')
    preview.onload = () => {
      if (mine !== choice) return
      if (preview.naturalWidth !== WIDTH || preview.naturalHeight !== HEIGHT) {
        return done(${JSON.stringify(`Your picture must be exactly ${AD_PICTURE.width} by ${AD_PICTURE.height} pixels.`)})
      }
      const reader = new FileReader()
      reader.onload = () => {
        if (mine !== choice) return
        picture = String(reader.result).split(',')[1] || null
        done(picture ? '' : 'Choose your picture again.')
      }
      reader.onerror = () => done('Choose your picture again.')
      reader.readAsDataURL(chosen)
    }
    preview.src = shown
    preview.hidden = false
  })
  send.addEventListener('click', async () => {
    say('')
    const spot = document.querySelector('input[name="spot"]:checked')
    if (loading) return say('Your picture is still loading. Try again in a moment.')
    if (!picture) return say('Choose your picture first.')
    sending = true; update()
    status.textContent = 'Sending...'
    try {
      const response = await fetch(${JSON.stringify(ADVERTISE_SEND_PATH)}, {
        method: 'POST', credentials: 'same-origin', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ spot: spot ? spot.value : '', picture, link: $('link').value, line: $('alt').value, email: $('mail').value }),
      })
      const answer = await response.json().catch(() => ({}))
      if (response.status === 201) {
        status.textContent = 'Sent. The builder will answer by email. Nothing is charged until you accept.'
        return
      }
      status.textContent = ''
      say(typeof answer.error === 'string' ? answer.error : ${JSON.stringify(AD_REQUEST_REFUSALS.unconfirmed)})
    } catch {
      status.textContent = ''
      say(${JSON.stringify(AD_REQUEST_REFUSALS.unconfirmed)})
    } finally {
      sending = false; update()
    }
  })
})()
`
