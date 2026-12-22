// The card you send, the free credit, and the goodbye.
export const POSTCARD_PAGE_PART_18_LAST_CARDS = `  const UNSURE = "We couldn't tell if that went through. Try again. It can't send twice in one day."

  function hiFrom(p) {
    const share = el('share'), pic = el('pic'), facts = el('facts'), acts = el('acts'), corner = ownPostage(p)
    const rows = [
      ['Type', p.type[0].replace('The ', '')], ['Days', p.days && num(p.days)], ['Says', p.top[0]?.[0]],
      ['Talks to', p.talk[0]?.[0]], ['Sounds', p.age && p.age + ' years old'],
    ].filter(([, value]) => value).slice(0, 4)
    facts.append(...rows.map(([name, value], i) => {
      const row = at(el('rise'), i), fact = el('', value, 'b')
      fact.style.fontSize = Math.min(6, 62 / wide(value)) + 'cqw'
      row.append(el('', name, 'span'), fact)
      return row
    }))
    corner.className = 'corner'
    pic.append(
      skyline(p.no * 13 + 10, 'night'),
      txt(heading('k', 'Hi from'), el('gap'), el('gap'), letters(p.h, 74, p.h.split(/[-_]/).length > 2 ? 14 : 22)), facts, corner,
    )
    sharing(acts, home)
    share.append(pic, acts)
    return paper(share)
  }

  function goodbye(p) {
    const acts = el('acts end')
    sharing(acts, home)
    return front(
      skyline(p.no * 13 + 14, 'dusk', { tall: .8 }),
      txt(kick('That was ' + p.h + "'s " + YEAR), el('gap'), at(el('h pop', 'See you next year!'), 2)), acts,
    )
  }

  const onItsWay = name => front(
    skyline(77, 'night'),
    txt(heading('k pop', 'On its way!'), el('gap'), bigName(name, 15, 1), el('gap'), under('gets one free credit.', 3)),
  )

  // The city's own answer: who gets it, or a sentence saying why not.
  async function sendCredit(resident) {
    try {
      const response = await fetch('/api/postcards/credit', {
        method: 'POST',
        credentials: 'same-origin',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'same-origin',
        referrer: '/postcards',  // not whose postcard was open
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ resident }),
      })
      const answer = await response.json()
      if (response.ok && answer.sent === true) return { sentTo: answer.resident }
      if (typeof answer.error === 'string') return { refusal: answer.error }
    } catch {
      // No answer, or one that can't be read: the credit may have gone out.
    }
    return { refusal: UNSURE }
  }

  // The card shrinks into a mailbox, and the answer is dealt in its place. The visitor may have
  // gone on to another card, or another postcard (cards is the one it was sent from), by then.
  function mailCard(cards, i, name) {
    cards[i] = () => onItsWay(name)
    if (deck !== cards || now !== i) { toast(name + ' gets one free credit.'); return }
    const deal = () => {
      $('table').replaceChildren()
      show(i, 1)
      $('next').focus({ preventScroll: true })
    }
    if (calm) { deal(); return }
    const card = $('table').querySelector('.card:not(.gone)'), box = mailbox()
    card.classList.remove('in')
    card.classList.add('fly')
    $('table').append(box)
    // A box that has been cleared away means the visitor has already moved on.
    setTimeout(() => { if (box.matches('#table > :not(.gone)')) deal() }, 1500)
  }

  function freeCredit() {
    const form = el('give', undefined, 'form'), input = el('', undefined, 'input'), wrap = el('pickwrap')
    const send = el('btn', 'Send a free credit', 'button'), skip = el('nah', 'No thanks', 'button')
    Object.assign(input, { id: 'gift', placeholder: 'Name or number', autocomplete: 'off', autocapitalize: 'off', spellcheck: false, maxLength: 80 })
    input.setAttribute('aria-label', 'Resident who gets the credit, name or number')
    wrap.append(input)
    picker(input, () => city)
    skip.type = 'button'
    skip.addEventListener('click', () => show(now + 1, 1))
    form.append(heading('note', 'One left. Who gets it?'), wrap, send, skip, el('fine', 'You can send one a day. 25 go out a day in total.', 'p'))
    form.addEventListener('submit', async e => {
      e.preventDefault()
      const cards = deck, i = now
      if (!input.value.trim()) { toast('Type a name or number first.'); return }
      hush()  // an answer to the last try is not an answer to this one
      send.disabled = true
      const { sentTo, refusal } = await sendCredit(input.value)
      send.disabled = false
      if (refusal) {
        const said = deck === cards && now === i ? refusal : 'About the free credit: ' + refusal
        toast(said, readable(said))
      }
      else mailCard(cards, i, sentTo)
    })
    return paper(postage('', 'DEC 25', '?'), form)
  }

  // Every card for this resident, in order. Without a list of the city there is no credit card.
  function layOut(p) {
    const cards = statCards(p)
    home = cards.length
    deck = [...cards, () => hiFrom(p), ...(city ? [freeCredit] : []), () => goodbye(p)]
  }

  // When the city's list comes after the postcard has opened, the credit card still goes in
  // before the last card, unless the visitor is already on that one.
  function addCredit() {
    const last = deck.length - 1
    if (now >= last) return
    deck.splice(last, 0, freeCredit)
    $('bars').append(el('', undefined, 'i'))
  }

`
