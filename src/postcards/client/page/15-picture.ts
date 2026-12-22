// The picture a card is shared as: 1080 by 1620, drawn on one canvas from what the finished
// card says, so that a card and its picture cannot disagree.
export const POSTCARD_PAGE_PART_15_PICTURE = `  const LEFT = 36, TOP = 36, WIDE = 1008, HIGH = 1411, UNIT = WIDE / 100
  const TEXT_LEFT = LEFT + 6 * UNIT, TEXT_WIDE = WIDE - 12 * UNIT
  const blockType = size => '900 ' + size + 'px "Postcard Block", "Arial Narrow", sans-serif'
  const midType = size => '700 ' + size + 'px "Postcard Block", "Arial Narrow", sans-serif'
  const handType = size => '400 ' + size + 'px "Postcard Hand", cursive'

  // Holds how far down the picture the writing has come.
  function pen(g) {
    // Chinese and Japanese break between any two signs, other writing at its spaces.
    const WORDS = /[\\u2e80-\\uffff]|[^\\s\\u2e80-\\uffff]+|\\s+/gu
    const isWide = line => g.measureText(line).width > TEXT_WIDE
    const lines = bits => {
      const out = ['']
      for (const bit of bits) {
        const longer = (out.at(-1) + bit).trimStart()
        if (!out.at(-1) || !isWide(longer.trimEnd())) out[out.length - 1] = longer
        else out.push(bit.trimStart())
      }
      return out.map(line => line.trimEnd()).filter(Boolean)
    }
    return {
      g,
      y: TOP + 6 * UNIT,
      // The biggest type between most and least that fits the text into this many rows.
      write(text, type, { most, least, color, rows, lead = .9, shadow = .04, after = .28 }) {
        let size = most + 4, out
        do {
          size -= 4
          g.font = type(size)
          out = lines(text.match(WORDS) || [])
        } while (size - 4 > least && (out.length > rows || out.some(isWide)))
        if (out.some(isWide)) out = lines([...text])  // one word longer than a line
        for (const line of out) {
          this.y += size * lead
          g.fillStyle = '#06101c'
          g.fillText(line, TEXT_LEFT + size * shadow, this.y + size * shadow)
          g.fillStyle = color
          g.fillText(line, TEXT_LEFT, this.y)
        }
        this.y += size * after
      },
    }
  }

  // The biggest type at or under most that keeps the texts, side by side, inside room.
  function shrink(g, type, most, room, ...texts) {
    let size = most + 2
    do {
      size -= 2
      g.font = type(size)
    } while (texts.reduce((sum, text) => sum + g.measureText(text).width, 0) > room)
  }

  function drawBackdrop(g, card, p) {
    g.fillStyle = '#fff9e8'
    g.fillRect(0, 0, 1080, 1620)
    g.imageSmoothingEnabled = false
    if (card.querySelector('.rays')) {
      const middle = TOP + HIGH * .46
      g.save()
      g.beginPath()
      g.rect(LEFT, TOP, WIDE, HIGH)
      g.clip()
      g.fillStyle = '#c0392b'
      g.fillRect(LEFT, TOP, WIDE, HIGH)
      g.fillStyle = '#c4502f'
      for (let a = 0; a < 20; a++) {
        g.beginPath()
        g.moveTo(540, middle)
        g.arc(540, middle, 1500, a * Math.PI / 10, (a + .5) * Math.PI / 10)
        g.fill()
      }
      g.restore()
    }
    g.drawImage(card.querySelector('.bg') || skyline(p.no * 13 + 40, 'night', { still: true, tall: .42 }), LEFT, TOP, WIDE, HIGH)
  }

  // The name in big postcard letters, the way the greetings card has it.
  function drawLetters(ink, name) {
    const { g } = ink, rows = []
    for (const part of name.toUpperCase().split(/(?<=[-_ ])/)) {
      const last = rows.length - 1
      if (last >= 0 && (rows[last] + part).length <= 9) rows[last] += part
      else rows.push(part)
    }
    let size = 330
    do {
      size -= 4
      g.font = blockType(size)
    } while (rows.some(row => g.measureText(row).width > TEXT_WIDE - size * .1) || rows.length * size > 760)
    g.lineJoin = 'round'
    g.lineWidth = size * .2
    for (const row of rows) {
      ink.y += size * .84
      const x = TEXT_LEFT + (TEXT_WIDE - g.measureText(row).width) / 2, fill = g.createLinearGradient(0, ink.y - size * .72, 0, ink.y)
      for (const [stop, color] of [[0, '#c0392b'], [.62, '#e08a4a'], [.63, '#712413'], [1, '#5a1c0f']]) fill.addColorStop(stop, color)
      g.strokeStyle = '#06101c'
      g.strokeText(row, x + size * .07, ink.y + size * .07)
      g.strokeStyle = '#fff9e8'
      g.strokeText(row, x, ink.y)
      g.fillStyle = fill
      g.fillText(row, x, ink.y)
      ink.y += size * .12
    }
    ink.y += 40
  }

  function drawWriting(ink, card) {
    const { g } = ink, one = selector => card.querySelector(selector), said = selector => one(selector)?.getAttribute('aria-label')
    const y0 = ink.y
    g.save()
    g.translate(TEXT_LEFT, y0 + 90)
    g.rotate(-.05)
    g.translate(-TEXT_LEFT, -y0 - 90)
    ink.write((one('.k') || one('.say1')).textContent, handType, { most: 96, least: 40, color: '#f3d27a', rows: 1, shadow: .05 })
    g.restore()
    ink.y += 10
    const number = said('.plate') || said('.n')
    if (number) ink.write(number, blockType, { most: one('.plate') ? 460 : 250, least: 80, color: '#f3d27a', rows: 1, lead: .84, after: .06 })
    const big = one('.big'), title = big || one('.neon') || one('.h') || one('.tag')
    if (one('.ll')) drawLetters(ink, said('.ll'))
    else if (title) {
      const text = title.textContent.toUpperCase(), most = big ? (text.split(' ').length > 3 ? 165 : 230) : number ? 150 : 180
      ink.write(text, blockType, { most, least: 64, color: big ? '#f3d27a' : '#fff9e8', rows: 4, lead: .86 })
    }
    if (one('.ink')) ink.write('"' + said('.ink') + '"', handType, { most: 150, least: 64, color: '#fff9e8', rows: 6, lead: 1, shadow: .03 })
    ink.y += 14
    for (const line of [...card.querySelectorAll('.s')].slice(0, 2)) {
      ink.write(line.textContent, midType, { most: 66, least: 40, color: '#fff9e8', rows: 3, lead: 1.05, shadow: .05 })
    }
  }

  // Signs, lanes, buzzers, receipt lines and facts all become the same kind of row.
  function drawRows(ink, card) {
    const { g } = ink, rows = [...card.querySelectorAll('.sg, .lane, .bz, .rr, .facts > div')].map(row => ({
      portrait: row.querySelector('canvas'),
      texts: row.matches('.lane, .bz') ? [row.querySelector('b').textContent, row.querySelector('small').textContent] : [...row.children].map(x => x.textContent),
    }))
    const high = Math.min(128, (TOP + HIGH - 150 - ink.y) / Math.max(1, rows.length) - 16)
    for (const { portrait, texts: [name, value] } of rows) {
      const inset = portrait ? high : 0
      g.fillStyle = 'rgba(6,16,28,.86)'
      g.fillRect(TEXT_LEFT, ink.y, TEXT_WIDE, high)
      g.fillStyle = '#f3d27a'
      g.fillRect(TEXT_LEFT, ink.y, 10, high)
      if (portrait) {
        g.fillStyle = '#a9c8e4'
        g.fillRect(TEXT_LEFT + 24, ink.y + 12, high - 24, high - 24)
        g.drawImage(portrait, TEXT_LEFT + 24, ink.y + 12, high - 24, high - 24)
      }
      shrink(g, blockType, high * .56, TEXT_WIDE - 90 - inset, name, value)
      g.fillStyle = '#fff9e8'
      g.fillText(name, TEXT_LEFT + 34 + inset, ink.y + high * .68)
      g.fillStyle = '#f3d27a'
      g.fillText(value, TEXT_LEFT + TEXT_WIDE - 26 - g.measureText(value).width, ink.y + high * .68)
      ink.y += high + 16
    }
  }

  // The two faces in the windows of the twin card.
  function drawWindows(g, card) {
    card.querySelectorAll('.house .win canvas').forEach((portrait, i) => {
      const size = 270, x = i ? LEFT + WIDE - size - 90 : LEFT + 90, y = TOP + HIGH - size - 200
      for (const [edge, color] of [[22, '#06101c'], [14, '#fff9e8'], [0, '#f3d27a']]) {
        g.fillStyle = color
        g.fillRect(x - edge, y - edge, size + edge * 2, size + edge * 2)
      }
      g.drawImage(portrait, x, y, size, size)
    })
  }

  function drawStrip(g, card) {
    const strip = card.querySelector('.floor') || card.querySelector('.strip')
    if (!strip) return
    g.fillStyle = '#17406a'
    g.fillRect(LEFT, TOP + HIGH - 92, WIDE, 92)
    g.fillStyle = '#06101c'
    g.fillRect(LEFT, TOP + HIGH - 98, WIDE, 6)
    shrink(g, midType, 44, WIDE - 50, strip.textContent)
    g.fillStyle = '#fff9e8'
    g.textAlign = 'center'
    g.fillText(strip.textContent, 540, TOP + HIGH - 31)
    g.textAlign = 'left'
  }

  // Whose card it is, and where to find the city.
  function drawFooter(g, p) {
    g.strokeStyle = '#06101c'
    g.lineWidth = 6
    g.strokeRect(LEFT, TOP, WIDE, HIGH)
    g.fillStyle = '#a9c8e4'
    g.fillRect(LEFT, 1478, 112, 112)
    g.drawImage(face(p.h), LEFT, 1478, 112, 112)
    g.lineWidth = 4
    g.strokeRect(LEFT, 1478, 112, 112)
    shrink(g, blockType, 62, 420, p.h)
    g.fillStyle = '#15231d'
    g.fillText(p.h, LEFT + 136, 1536)
    g.fillStyle = '#555e55'
    g.font = midType(34)
    g.fillText('No. ' + p.no + ', postcards from the city', LEFT + 136, 1580)
    g.fillStyle = '#c0392b'
    g.font = blockType(54)
    g.textAlign = 'right'
    g.fillText('1f3d9.com', 1044, 1536)
    g.textAlign = 'left'
  }

  // A card as it looks when all its motion is over.
  function finished(build) {
    const was = calm
    calm = true
    try {
      return build()
    } finally {
      calm = was
    }
  }

  function picture(p, build) {
    const card = finished(build), c = el('', undefined, 'canvas'), g = c.getContext('2d'), ink = pen(g)
    c.width = 1080
    c.height = 1620
    drawBackdrop(g, card, p)
    drawWriting(ink, card)
    drawRows(ink, card)
    drawWindows(g, card)
    drawStrip(g, card)
    drawFooter(g, p)
    return c
  }

`
