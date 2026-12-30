// The first screen, the buttons, keys and swipes, and what happens when the page opens.
import {
  ANNOUNCEMENT_STORAGE_KEY,
  parseSeenAnnouncementIds,
  rememberAnnouncement,
} from '../../../window-client/announcement.ts'
import { POSTCARD_SEEN_ID } from '../../edition.ts'

export const POSTCARD_PAGE_PART_20_START = `  // Someone on this page has their postcard, so the window never offers them the envelope.
  if (OPEN) try {
    const parse = ${parseSeenAnnouncementIds.toString()}
    const remember = ${rememberAnnouncement.toString()}
    const key = ${JSON.stringify(ANNOUNCEMENT_STORAGE_KEY)}
    localStorage.setItem(key, JSON.stringify(remember(parse(localStorage.getItem(key)), ${JSON.stringify(POSTCARD_SEEN_ID)})))
  } catch {}  // Without browser storage the window may still show it once.

  // While the postcard is open, the city's own list of names comes along for the free credit.
  // The postcard never waits for it.
  if (OPEN) read('/api/window?view=directory', 8000).then(({ residents }) => {
    city = residents.filter(resident => !resident.retirement_state)
    addCredit()
  }).catch(() => {})  // Without it there is no credit card.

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

  // A swipe turns the card. So does a tap: the left side goes back, the rest goes on. On the
  // credit card a tap on the paper only puts a phone's keyboard away.
  let from = null
  $('table').addEventListener('pointerdown', e => { from = e.target.closest('button, form') ? null : e.clientX })
  $('table').addEventListener('pointercancel', () => { from = null })
  $('table').addEventListener('pointerup', e => {
    if (from === null) return
    const moved = e.clientX - from, isSwipe = Math.abs(moved) > 40, { left, width } = $('table').getBoundingClientRect()
    from = null
    if (!isSwipe && deck[now] === freeCredit) return
    const dir = isSwipe ? (moved < 0 ? 1 : -1) : e.clientX - left < width * .28 ? -1 : 1
    show(now + dir, dir)
  })

  $('hero').replaceChildren(cover())
  snow($('snow'))
  if (document.body.dataset.resident) openPostcard(document.body.dataset.resident)
`
