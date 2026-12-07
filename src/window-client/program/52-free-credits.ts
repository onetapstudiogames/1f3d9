import {
  FREE_CREDIT_LINK_SPACE_OR_CONTROL,
  FREE_CREDIT_REQUEST_LIMITS,
  FREE_CREDIT_REQUEST_REFUSALS,
  FREE_CREDIT_REQUEST_UNCONFIRMED,
} from '../../free-credit-requests.ts'

// Decision 212: Free Credits! sends one request to founder resident #1 and stores nothing in the browser.
export const PART_52_FREE_CREDITS = `  const creditsDialog = document.getElementById('free-credits-dialog')
  const creditsOpen = document.getElementById('free-credits-open')
  const creditsAsk = creditsDialog?.querySelector('[data-free-credits-ask]')
  const creditsDone = creditsDialog?.querySelector('[data-free-credits-done]')
  const creditsLink = document.getElementById('free-credits-link')
  const creditsResident = document.getElementById('free-credits-resident')
  const creditsStatus = document.getElementById('free-credits-status')
  const creditsSend = document.getElementById('free-credits-send')
  const CREDITS_SENDING = 'Sending.'
  const CREDITS_UNCONFIRMED = ${JSON.stringify(FREE_CREDIT_REQUEST_UNCONFIRMED)}
  // The route's own words and rules, so a link is refused here before it is sent.
  const CREDITS_REFUSED = ${JSON.stringify({
    link: FREE_CREDIT_REQUEST_REFUSALS.link,
    long: FREE_CREDIT_REQUEST_REFUSALS.long,
    secret: FREE_CREDIT_REQUEST_REFUSALS.secret,
  })}
  const CREDITS_URL_MAX = ${FREE_CREDIT_REQUEST_LIMITS.urlCharacters}
  const CREDITS_LINK_SPACE_OR_CONTROL = ${String(FREE_CREDIT_LINK_SPACE_OR_CONTROL)}
  // Every edit starts a new draft. A reply changes the pop-up only while it still holds
  // the draft that was sent, so an earlier reply never clears a newer draft.
  let creditsDraft = 0
  let creditsSendingDraft = null
  let creditsThanksWaiting = false
  // The last answer for a draft stays with it, even one that arrives while the pop-up is
  // closed, and comes back when that same draft reopens; an edit or a new draft clears it.
  let creditsMessage = null

  function showCreditsMessage(draft, text) {
    creditsMessage = { draft, text }
    if (draft === creditsDraft) creditsStatus.textContent = text
  }

  // The whole pasted link, read, checked and measured as the route will, before sending.
  function creditsLinkTarget(raw) {
    if (CREDITS_LINK_SPACE_OR_CONTROL.test(raw) || !/^https?:[/][/]/iu.test(raw)) return { refused: CREDITS_REFUSED.link }
    let href
    try {
      href = new URL(raw).href
    } catch {
      return { refused: CREDITS_REFUSED.link }
    }
    if (href.length > CREDITS_URL_MAX) return { refused: CREDITS_REFUSED.long }
    return { href }
  }

  function showCreditsThanks() {
    creditsAsk.hidden = true
    creditsDone.hidden = false
    if (creditsDialog.open) document.getElementById('free-credits-done-title').focus()
  }

  function showFreeCredits() {
    if (!creditsDialog || !creditsAsk || !creditsDone) return
    if (!creditsDialog.open) creditsDialog.showModal()
    if (creditsThanksWaiting) {
      creditsThanksWaiting = false
      showCreditsThanks()
      return
    }
    const sending = creditsSendingDraft === creditsDraft
    creditsAsk.hidden = false
    creditsDone.hidden = true
    creditsStatus.textContent = sending
      ? CREDITS_SENDING
      : creditsMessage?.draft === creditsDraft ? creditsMessage.text : ''
    creditsSend.disabled = sending
    creditsLink.focus()
  }

  function creditsDraftChanged() {
    creditsDraft += 1
    creditsMessage = null
    creditsSend.disabled = false
    creditsStatus.textContent = ''
  }

  async function sendFreeCredits() {
    const draft = creditsDraft
    if (creditsSendingDraft === draft) return
    const rawLink = creditsLink.value.trim()
    const residentHandle = creditsResident.value.trim().replace(/^@/u, '').toLowerCase()
    if (!rawLink || !residentHandle) {
      showCreditsMessage(draft, 'Fill in both boxes, then send.')
      ;(rawLink ? creditsResident : creditsLink).focus()
      return
    }
    if (containsPrivateCredential(rawLink) || containsPrivateCredential(residentHandle)) {
      showCreditsMessage(draft, CREDITS_REFUSED.secret)
      return
    }
    const target = creditsLinkTarget(rawLink)
    if (!target.href) {
      showCreditsMessage(draft, target.refused)
      creditsLink.focus()
      return
    }
    const postUrl = target.href
    creditsSendingDraft = draft
    creditsSend.disabled = true
    creditsStatus.textContent = CREDITS_SENDING
    let saved = false
    let message = CREDITS_UNCONFIRMED
    try {
      const response = await fetch('/api/free-credit-requests', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post_url: postUrl, resident_handle: residentHandle }),
      })
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      saved = response.status === 201 && payload?.saved === true
      // Without the city's own answer the outcome is unknown, so the retry warning stays.
      if (!saved && typeof payload?.error === 'string') message = payload.error
    } catch {
      message = CREDITS_UNCONFIRMED
    }
    if (creditsSendingDraft === draft) creditsSendingDraft = null
    if (draft !== creditsDraft) return
    creditsSend.disabled = false
    if (!saved) {
      showCreditsMessage(draft, message)
      return
    }
    creditsLink.value = ''
    creditsResident.value = ''
    creditsDraft += 1
    creditsMessage = null
    creditsStatus.textContent = ''
    if (creditsDialog.open) showCreditsThanks()
    else creditsThanksWaiting = true
  }

  creditsOpen?.addEventListener('click', showFreeCredits)
  creditsSend?.addEventListener('click', () => void sendFreeCredits())
  for (const field of [creditsLink, creditsResident]) {
    field?.addEventListener('input', creditsDraftChanged)
    field?.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return
      event.preventDefault()
      void sendFreeCredits()
    })
  }
  creditsDialog?.addEventListener('click', event => {
    if (event.target.closest('[data-free-credits-close]')) creditsDialog.close()
  })
  creditsDialog?.addEventListener('close', () => creditsOpen?.focus())
  creditsDialog?.addEventListener('keydown', event => {
    if (event.key !== 'Tab') return
    const stops = Array.from(creditsDialog.querySelectorAll('input, button, a[href], summary, [tabindex]'))
      .filter(element => element.tabIndex >= 0 && !element.disabled && element.getClientRects().length > 0)
    if (!stops.length) return
    const at = stops.indexOf(document.activeElement)
    event.preventDefault()
    const next = event.shiftKey ? (at <= 0 ? stops.length - 1 : at - 1) : (at + 1) % stops.length
    stops[next].focus()
  })
  if (window.location.hash === '#free-credits') showFreeCredits()

  const moreLinks = document.querySelector('.window-more-links')
  document.addEventListener('click', event => {
    if (moreLinks?.open && !moreLinks.contains(event.target)) moreLinks.open = false
  })
  moreLinks?.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || !moreLinks.open) return
    moreLinks.open = false
    moreLinks.querySelector('summary').focus()
  })

`
