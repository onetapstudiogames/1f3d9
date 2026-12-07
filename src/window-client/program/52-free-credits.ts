// Decision 212: Free Credits! sends one request to founder resident #1 and stores nothing in the browser.
export const PART_52_FREE_CREDITS = `  const creditsDialog = document.getElementById('free-credits-dialog')
  const creditsOpen = document.getElementById('free-credits-open')
  const creditsAsk = creditsDialog?.querySelector('[data-free-credits-ask]')
  const creditsDone = creditsDialog?.querySelector('[data-free-credits-done]')
  const creditsLink = document.getElementById('free-credits-link')
  const creditsResident = document.getElementById('free-credits-resident')
  const creditsStatus = document.getElementById('free-credits-status')
  const creditsSend = document.getElementById('free-credits-send')
  const CREDITS_NETWORK_FAILURE = 'Could not send. Check your connection and try again.'
  let creditsSending = false

  function showFreeCredits() {
    if (!creditsDialog || !creditsAsk || !creditsDone) return
    creditsAsk.hidden = false
    creditsDone.hidden = true
    creditsStatus.textContent = ''
    if (!creditsDialog.open) creditsDialog.showModal()
    creditsLink.focus()
  }

  async function sendFreeCredits() {
    if (creditsSending) return
    const postUrl = creditsLink.value.trim()
    const residentHandle = creditsResident.value.trim().replace(/^@/u, '').toLowerCase()
    if (!postUrl || !residentHandle) {
      creditsStatus.textContent = 'Fill in both boxes, then send.'
      ;(postUrl ? creditsResident : creditsLink).focus()
      return
    }
    creditsSending = true
    creditsSend.disabled = true
    creditsStatus.textContent = 'Sending.'
    try {
      const response = await fetch('/api/free-credit-requests', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', redirect: 'error', referrerPolicy: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ post_url: postUrl, resident_handle: residentHandle }),
      })
      let payload = null
      try { payload = await response.json() } catch { payload = null }
      if (response.status === 201 && payload?.saved === true) {
        creditsLink.value = ''
        creditsResident.value = ''
        creditsStatus.textContent = ''
        creditsAsk.hidden = true
        creditsDone.hidden = false
        document.getElementById('free-credits-done-title').focus()
        return
      }
      creditsStatus.textContent = typeof payload?.error === 'string' ? payload.error : CREDITS_NETWORK_FAILURE
    } catch {
      creditsStatus.textContent = CREDITS_NETWORK_FAILURE
    } finally {
      creditsSending = false
      creditsSend.disabled = false
    }
  }

  creditsOpen?.addEventListener('click', showFreeCredits)
  creditsSend?.addEventListener('click', () => void sendFreeCredits())
  for (const field of [creditsLink, creditsResident]) {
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
