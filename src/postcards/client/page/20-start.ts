// The first screen, the buttons, keys and swipes, and what happens when the page opens.
export const POSTCARD_PAGE_PART_20_START = `  // While the postcard is open, the city's own list of names comes along for the free credit.
  const cityResidents = OPEN
    ? read('/api/window?view=directory', 8000).then(city => city.residents.filter(resident => !resident.retirement_state)).catch(() => null)
    : Promise.resolve(null)

  let names = []
  const drawNames = picker($('who'), () => names, openPostcard)
  read(NAMES, 15000).then(book => {
    names = book.residents
    if (document.activeElement === $('who')) drawNames()
  }).catch(() => {})  // Without the list a typed name still opens.

  $('who').addEventListener('input', () => { $('miss').textContent = '' })
  $('form').addEventListener('submit', e => { e.preventDefault(); openPostcard($('who').value) })
  $('next').addEventListener('click', () => { if (now === deck.length - 1) another(); else show(now + 1, 1) })
  $('prev').addEventListener('click', back)
  $('share').addEventListener('click', openSheet)
  $('shut').addEventListener('click', closeSheet)
  $('sheet').addEventListener('click', e => { if (e.target === $('sheet')) closeSheet() })

  addEventListener('keydown', e => {
    if (!$('sheet').hidden) { if (e.key === 'Escape') closeSheet(); return }
    if ($('show').hidden || e.target instanceof HTMLInputElement) return
    if (e.key === 'ArrowRight') show(now + 1, 1)
    if (e.key === 'ArrowLeft') back()
  })

  // A swipe turns the card. So does a tap: the left side goes back, the rest goes on.
  let from = null
  $('table').addEventListener('pointerdown', e => { from = e.target.closest('button, form') ? null : e.clientX })
  $('table').addEventListener('pointercancel', () => { from = null })
  $('table').addEventListener('pointerup', e => {
    if (from === null) return
    const moved = e.clientX - from, { left, width } = $('table').getBoundingClientRect()
    from = null
    const dir = Math.abs(moved) > 40 ? (moved < 0 ? 1 : -1) : e.clientX - left < width * .28 ? -1 : 1
    show(now + dir, dir)
  })

  $('hero').replaceChildren(cover())
  snow($('snow'))
  if (document.body.dataset.resident) openPostcard(document.body.dataset.resident)
`
