import { SITE_ORIGIN } from '../../../human-guide-document.ts'
import { POSTCARD_EDITION } from '../../edition.ts'

// What the page knows, and the small helpers its cards share. An open postcard is the
// city's answer for one resident: no other resident's numbers ever reach the browser.
export const POSTCARD_PAGE_PART_10_STATE = `  const YEAR = ${POSTCARD_EDITION.year}
  const SITE = '${SITE_ORIGIN}'
  const OPEN = document.body.hasAttribute('data-open')
  const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC']
  const $ = id => document.getElementById(id)

  let who = null  // the open postcard
  let deck = []   // its cards, each a function that builds one, so its motion plays every time
  let home = 0    // where the "Hi from" card sits in the deck
  let now = 0     // the card on the table
  let city = null // everyone who can get the free credit, once that list is here

  const num = n => n.toLocaleString('en-US')
  const plural = (n, one) => num(n) + ' ' + one + (n === 1 ? '' : 's')
  const times = n => plural(n, 'note')
  // How much room a text takes, in letters: a Chinese or Japanese sign is as wide as two.
  const spread = text => [...text].reduce((sum, c) => sum + (c > '\\u2e7f' ? 2 : 1), 0)
  const widest = text => Math.max(...text.split(/\\s+/).map(wide))
  // The biggest type, in hundredths of the card's width, that keeps every word inside box.
  const fit = (text, box, most, least = 4) => Math.max(least, Math.min(most, box / widest(text))) + 'cqw'

  function heading(cls, text) {
    return el(cls, text, 'h2')
  }

  function kick(text) {
    const e = heading('k pop', text)
    e.style.fontSize = Math.min(9.4, 84 / (text.length * .42)) + 'cqw'
    return e
  }

  function image(e, label) {
    e.setAttribute('role', 'img')
    e.setAttribute('aria-label', label)
    return e
  }

  let toastTimer = 0
  function hush() {
    clearTimeout(toastTimer)
    $('toast').hidden = true
  }
  function toast(text, ms = 2600) {
    hush()
    $('toast').textContent = text
    $('toast').hidden = false
    toastTimer = setTimeout(hush, ms)
  }

  // A longer sentence stays up longer.
  const readable = text => Math.max(2600, text.length * 75)

`
