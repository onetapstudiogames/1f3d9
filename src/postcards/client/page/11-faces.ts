// Portraits, drawn from the postcard's own pictures, or a little house for a resident that
// has not drawn one or whose picture the public can no longer see.
export const POSTCARD_PAGE_PART_11_FACES = `  const HOUSE = ['........', '...rr...', '..rrrr..', '.rrrrrr.', '..wwww..', '..wyyw..', '..wyyw..', 'ssssssss']
  const HOUSE_COLORS = { r: '#ad3f25', w: '#15231d', y: '#f0c95f', s: '#fff9e8' }

  function face(name) {
    const c = el('', undefined, 'canvas'), g = c.getContext('2d'), art = who && Object.hasOwn(who.art, name) ? who.art[name] : null
    const dot = (color, x, y) => { g.fillStyle = color; g.fillRect(x, y, 1, 1) }
    c.width = c.height = 8
    c.setAttribute('aria-hidden', 'true')
    if (art) art.indices.forEach((k, n) => { if (k !== null) dot(art.palette[k], n % 8, n >> 3) })
    else HOUSE.forEach((row, y) => [...row].forEach((ch, x) => { if (HOUSE_COLORS[ch]) dot(HOUSE_COLORS[ch], x, y) }))
    return c
  }

  const house = face('').toDataURL()

  // The stamp and postmark on the paper side of a card.
  function postage(name, day, no) {
    const top = el('top'), mark = el('pm'), stamp = el('stamp')
    mark.append('1F3D9', el('', day, 'b'), String(YEAR))
    stamp.append(face(name), el('', 'No. ' + no, 'b'))
    top.append(mark, stamp)
    return top
  }

  const ownPostage = p => postage(p.h, MONTHS[+p.joined.slice(5, 7) - 1] + ' ' + +p.joined.slice(8), p.no)

`
