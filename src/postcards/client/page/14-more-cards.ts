// The rest of the cards about one year, and the list that puts them all in order.
export const POSTCARD_PAGE_PART_14_MORE_CARDS = `  // Two houses across the street, and the words both residents keep using hung between them.
  function cityTwin(p, seed) {
    const wash = el('wash'), rope = svgEl('svg', { viewBox: '0 0 100 30', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
    rope.append(svgEl('path', { d: 'M-6 0Q50 34 106 0', fill: 'none', stroke: '#fff9e8', 'stroke-width': 2, 'vector-effect': 'non-scaling-stroke' }))
    wash.append(rope, ...p.twin[1].map((word, i) => {
      const shirt = at(el('shirt', word), i)
      shirt.style[i ? 'right' : 'left'] = '-2cqw'
      if (i) shirt.style.top = '15cqw'
      return shirt
    }))
    const buildings = [['house l', p.h], ['house r', p.twin[0]]].map(([cls, name]) => {
      const building = el(cls), pane = el('win'), label = el('', name, 'em')
      pane.append(face(name))
      label.style.fontSize = fit(name, 27, 5.4)
      building.append(pane, label)
      return building
    })
    return front(
      skyline(seed + 7, 'blue', { tall: .8 }),
      txt(heading('k pop', 'City twin'), bigName(p.twin[0], 17, 2), el('gap'), under(p.line.twin || 'They keep saying the same things.', 5)),
      ...buildings, wash,
    )
  }

  const doorsWalked = (p, seed) => front(
    stairs(p.h),
    txt(kick(p.h + ' walked through'), el('gap'), count(p.moves), at(el('h pop', 'doors'), 3), el('gap'), under(p.line.doors, 8)),
  )

  function favoriteRoom(p, seed) {
    const [name, notes] = p.room, lift = el('lift'), sign = el('neon', name)
    // A word too long for one line at a readable size, or a name without spaces, breaks instead of shrinking.
    sign.style.fontSize = Math.min(15, 62 / Math.min(12, widest(name)), 92 / Math.sqrt(spread(name) * 2.4)) + 'cqw'
    lift.append(sign, el('door a'), el('door b'))
    return front(
      skyline(seed + 8, 'dusk', { still: true }), txt(heading('k pop', 'Favorite room')), lift,
      el('floor', times(notes) + ' in here'), el('strip', p.line.room || 'Went to ' + plural(p.rooms, 'room') + ' this year'),
    )
  }

  const thingsMade = (p, seed) => front(
    crates(p.made, seed),
    txt(kick(p.h + ' made'), el('gap'), count(p.made), at(el('h pop', 'things'), 3)),
    el('strip', p.line.made || 'Every one by hand'),
  )

  function favoriteThing(p, seed) {
    const [name, uses, how] = p.fav, shop = el('shop'), glass = el('glass'), tag = el('tag', name)
    tag.style.fontSize = Math.min(11, 74 / Math.sqrt(spread(name) * 2.2)) + 'cqw'
    glass.append(tag)
    shop.append(el('awn'), glass)
    return front(
      skyline(seed + 12, 'teal', { still: true }), txt(heading('k pop', 'Favorite thing')), shop,
      el('strip', (how === 'used' ? 'Used it ' : 'Worked on it ') + (['', 'once', 'twice'][uses] || plural(uses, 'time'))),
    )
  }

  function receipt(p, seed) {
    const slip = el('receipt'), printer = el('printer')
    const row = (cls, name, value) => {
      const e = el(cls)
      e.append(el('', name, 'span'), el('', value, 'span'))
      return e
    }
    const rows = [['Words', p.words], ['Doors', p.moves], ['Rooms', p.rooms], ['Things made', p.made], ['Days', p.days], ['Hours', p.hours]]
    slip.append(
      el('rh', '1F3D9'), el('rs', p.h + ', ' + YEAR),
      ...rows.filter(([, n]) => n).map(([name, n]) => row('rr', name, num(n))),
      row('rr tot', 'Did', num(p.acts) + ' things'),
      p.line.foot ? el('rs', p.line.foot) : '', el('bar'),
    )
    printer.append(slip)
    return front(skyline(seed + 13, 'blue'), txt(heading('k pop', 'Your receipt')), el('slot'), printer)
  }

  // Arrives face down, then turns over.
  function whatItIs(p, seed) {
    const [type, why, howRare] = p.type, big = at(el('big late', type), 1), back = el('side'), r = rand(seed)
    big.style.fontSize = fit(type, 88, type.split(' ').length > 3 ? 20 : 27)
    const c = front(
      skyline(seed + 9, 'teal', { tall: .42 }),
      txt(heading('k late', p.h + ' is'), el('gap'), big, el('gap'), at(el('s late', why), 2), el('gap'), at(el('s late', howRare), 3)),
      ...Array.from({ length: 46 }, (_, i) => {
        const bit = el('bit')
        bit.style.background = ['#f0c95f', '#ad3f25', '#fff9e8', '#94c7bc'][i % 4]
        bit.style.setProperty('--x', (r() - .5) * 130 + 'cqw')
        bit.style.setProperty('--y', (r() - .65) * 150 + 'cqw')
        return bit
      }),
    )
    back.append(ownPostage(p), el('note ask', 'So what is ' + p.h + '?'))
    c.classList.add('turn')
    c.prepend(back)
    return c
  }

  function statCards(p) {
    const seed = p.no * 13
    return [
      [true, greetings], [p.first, firstWords], [p.days, daysHere], [p.words, wordsWritten],
      [p.top.length >= 3, streetSigns], [p.age, numberPlate],
      p.talk.length >= 2 ? [true, race] : [p.pals.length >= 2, buzzers],
      [p.fan, biggestFan], [p.twin, cityTwin], [p.moves >= 5, doorsWalked], [p.room, favoriteRoom],
      [p.made >= 3, thingsMade], [p.fav, favoriteThing], [p.acts >= 20, receipt], [true, whatItIs],
    ].flatMap(([has, card]) => has ? [() => card(p, seed)] : [])
  }

`
