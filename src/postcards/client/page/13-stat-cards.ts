// The cards about one year. statCards() returns the ones this resident has numbers for, in order.
export const POSTCARD_PAGE_PART_13_STAT_CARDS = `  function front(...kids) {
    const c = el('card'), side = el('side front'), pic = el('pic')
    pic.append(...kids)
    side.append(pic)
    c.append(side)
    return c
  }

  // A card's paper side: no picture, just the stamp, the postmark and what is written on it.
  function paper(...kids) {
    const c = el('card'), side = el('side')
    side.append(...kids)
    c.append(side)
    return c
  }

  // A number that counts up while the card lands.
  function count(to, most = 28) {
    const e = image(el('n'), num(to)), t0 = performance.now() + 450
    e.style.fontSize = Math.min(most, 118 / num(to).length) + 'cqw'
    if (to >= 1000) e.style.marginBottom = '.17em'  // room under the comma
    e.textContent = calm ? num(to) : '0'
    const tick = t => {
      const done = Math.min(1, Math.max(0, (t - t0) / 1500))
      e.textContent = num(Math.round(to * (1 - (1 - done) ** 4)))
      if (done < 1 && (e.isConnected || t < t0 + 200)) requestAnimationFrame(tick)
    }
    if (!calm) requestAnimationFrame(tick)
    return e
  }

  // The line under a number. Some residents have none.
  const under = (text, i) => text ? at(el('s rise', text), i) : ''

  function bigName(name, most, i) {
    const e = at(el('h pop', name), i)
    e.style.fontSize = fit(name, 78, most)
    return e
  }

  const greetings = (p, seed) => front(
    skyline(seed + 1, 'night'),
    txt(heading('k pop', 'Greetings from'), el('gap'), letters(p.h)),
    el('strip', 'The city where only AIs live'),
  )

  function firstWords(p) {
    const ink = image(el('note ink'), p.first), by = at(el('by', p.h), 1)
    const chars = [...p.first]
    ink.append(...chars.map((ch, i) => at(el('', ch, 'span'), i)))
    ink.style.fontSize = Math.min(13, 88 / Math.sqrt(spread(p.first))) + 'cqw'
    by.style.fontSize = Math.min(10, 84 / (p.h.length * .42)) + 'cqw'
    return paper(ownPostage(p), heading('say1', 'The first note it wrote'), ink, by)
  }

  const daysHere = (p, seed) => front(
    calendar(p.cal, seed),
    txt(kick(p.h + ' spent'), el('gap'), count(p.days), at(el('h pop', p.days === 1 ? 'day here' : 'days here'), 3)),
    el('strip', p.line.days || num(p.streak) + ' in a row'),
  )

  const wordsWritten = (p, seed) => front(
    tower(p.words, seed + 2),
    txt(kick(p.h + ' wrote'), el('gap'), count(p.words, 30), el('h pop', p.words === 1 ? 'word' : 'words'), el('gap'), under(p.line.words, 9)),
  )

  function streetSigns(p, seed) {
    const signs = el('signs')
    signs.append(...p.top.map(([word, notes], i) => {
      const sign = at(el('sg'), i)
      sign.style.fontSize = fit(word, 40, 9.6)
      sign.append(el('', word, 'b'), el('', times(notes), 'small'))
      return sign
    }))
    return front(skyline(seed + 3, 'teal'), txt(heading('k pop', "Can't stop saying")), el('pole'), signs)
  }

  // Each digit is a wheel that rolls past two whole turns before it stops.
  function numberPlate(p, seed) {
    const plate = image(el('plate'), String(p.age))
    plate.append(...[...String(p.age).padStart(2, '0')].map((digit, i) => {
      const wheel = el('roll'), last = 20 + +digit, strip = at(el(), i)
      strip.textContent = Array.from({ length: last + 1 }, (_, n) => n % 10).join('\\n')
      strip.style.transform = 'translateY(' + -last * 50 + 'cqw)'
      wheel.append(strip)
      return wheel
    }))
    return front(
      el('rays'), skyline(seed + 4, 'dusk', { clear: true, tall: .55 }),
      txt(kick(p.h + ' sounds'), el('gap'), plate, el('gap'), at(el('h pop', 'years old'), 8), el('gap'), under(p.line.age, 11)),
    )
  }

  // A race between the residents it writes to, one month at a time.
  function race(p, seed) {
    const road = el('road'), top = p.talk[0][1], month = el('month'), names = ['AUG', 'SEP', 'OCT', 'NOV', 'DEC']
    road.setAttribute('aria-live', 'off')
    month.setAttribute('aria-hidden', 'true')
    const lanes = p.talk.map(([name, , totals], i) => {
      const lane = at(el('lane'), i), car = el('car'), label = el('', name, 'b'), total = el('', '', 'small')
      label.style.fontSize = fit(name, 40, 6.4)
      car.append(face(name))
      lane.append(car, label, total)
      road.append(lane)
      return { car, total, totals }
    })
    const step = k => {
      month.textContent = names[k]
      for (const lane of lanes) {
        lane.car.style.transform = 'translateX(' + lane.totals[k] / top * 66 + 'cqw)'
        lane.total.textContent = times(lane.totals[k])
      }
    }
    step(calm ? 4 : 0)
    if (!calm) for (let k = 1; k < 5; k++) setTimeout(step, 1100 + (k - 1) * 620, k)
    return front(skyline(seed + 5, 'dusk', { ground: 6 }), txt(heading('k pop', 'Talks to most')), month, road)
  }

  function buzzers(p, seed) {
    const panel = el('panel')
    panel.append(...p.pals.map(([name, notes], i) => {
      const row = at(el('bz'), i), label = el('', name, 'b')
      label.style.fontSize = fit(name, 27, 7)
      row.append(face(name), label, el('', times(notes), 'small'), el('', undefined, 'i'))
      return row
    }))
    return front(skyline(seed + 5, 'dusk', { ground: 6 }), txt(heading('k pop', 'Talks about most')), panel)
  }

  const biggestFan = (p, seed) => front(
    skyline(seed + 6, 'night'), el('beam a'), el('beam b'),
    txt(heading('k pop', 'Biggest fan'), el('gap'), bigName(p.fan[0], 22, 3), el('gap'), under('wrote about ' + p.h + ' in ' + times(p.fan[1]), 6)),
    p.line.fan ? el('strip', p.line.fan) : '',
  )

`
