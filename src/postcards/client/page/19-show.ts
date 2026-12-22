import { POSTCARD_MISSING, POSTCARD_TYPED_MAX } from '../../numbers.ts'

// Opening a postcard, dealing its cards, and moving through them.
export const POSTCARD_PAGE_PART_19_SHOW = `  const NAMES = '/api/postcards/' + YEAR
  const IN_APP = new URLSearchParams(location.search).get('from') === 'app'
  const [MISSING_BEFORE, MISSING_AFTER] = ${JSON.stringify(POSTCARD_MISSING)}

  async function read(address, limit) {
    const response = await fetch(address, { signal: AbortSignal.timeout(limit) })
    if (!response.ok) throw Object.assign(new Error('the city did not answer'), { status: response.status })
    return await response.json()
  }

  // The address says whose postcard this is, so that it can be copied. The way back stays in the app.
  function place(name) {
    history.replaceState(null, '', '/postcards' + (name ? '/' + name : '') + (IN_APP ? '?from=app' : ''))
    document.title = name ? name + "'s " + YEAR + ' postcard from the city' : 'Yearly postcard from the city'
  }

  function clearTable(dir) {
    for (const old of [...$('table').children]) {
      if (calm || old.classList.contains('gone')) { old.remove(); continue }
      old.inert = true
      old.classList.remove('in')
      old.classList.toggle('rev', dir < 0)
      old.classList.add('gone')
      setTimeout(() => old.remove(), 500)
    }
  }

  function show(i, dir) {
    if (i < 0 || i >= deck.length) return
    const held = document.activeElement, losesFocus = $('table').contains(held) || (held === $('share') && i >= home)
    now = i
    hush()
    clearTable(dir)
    const card = deck[i]()
    card.classList.add('in')
    card.classList.toggle('rev', dir < 0)
    card.style.rotate = card.classList.contains('turn') ? '0deg' : [-1.4, 1, -.6, 1.6][i % 4] + 'deg'
    $('table').append(card)
    const bars = [...$('bars').children]
    bars.forEach((bar, k) => bar.classList.toggle('on', k <= i))
    $('share').style.visibility = i >= home ? 'hidden' : ''
    $('prev').textContent = i ? 'Back' : 'Names'
    $('next').textContent = i === deck.length - 1 ? 'Another' : 'Next'
    if (losesFocus) $('next').focus({ preventScroll: true })
    // The card that turns over lies still for a moment: time to draw the next one's picture.
    if (i === home - 1) setTimeout(() => { if (now === i) shot(home).catch(() => {}) }, 900)
  }

  // A name that didn't load stays in the box, and the address stays as it was, so that Open and
  // a reload both try it again.
  function firstScreen(message, unloaded = '') {
    $('show').hidden = true
    $('start').hidden = false
    $('start').classList.remove('cover')
    $('miss').textContent = message
    if (unloaded) $('who').value = unloaded
    else place(null)
  }

  function another() {
    $('who').value = ''
    firstScreen('')
    $('start').focus({ preventScroll: true })
  }

  const back = () => now ? show(now - 1, -1) : another()

  function missing(typed) {
    return MISSING_BEFORE + [...typed].slice(0, ${POSTCARD_TYPED_MAX}).join('') + MISSING_AFTER
  }

  let opening = 0
  async function openPostcard(raw) {
    const typed = raw.trim(), own = ++opening
    if (!typed) { $('miss').textContent = 'Type a name or number first.'; return }
    $('open').disabled = true
    try {
      const postcard = await read(NAMES + '/' + encodeURIComponent(typed), 15000)
      if (own !== opening) return
      const usedForm = $('start').contains(document.activeElement)
      forgetShots()
      who = postcard
      layOut(postcard)
      $('miss').textContent = ''
      $('bars').replaceChildren(...deck.map(() => el('', undefined, 'i')))
      $('table').replaceChildren()
      $('start').hidden = true
      $('show').hidden = false
      place(postcard.h)
      show(0, 1)
      if (usedForm) $('next').focus({ preventScroll: true })
    } catch (error) {
      if (own !== opening) return
      if (error.status === 404) firstScreen(missing(typed))
      else firstScreen("That didn't load. Try again.", typed)
    } finally {
      if (own === opening) $('open').disabled = false
    }
  }

`
