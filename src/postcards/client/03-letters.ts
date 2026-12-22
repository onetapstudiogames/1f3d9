// Big postcard letters, one row per part of the name. The letters are windows
// onto a small skyline. The strip is drawn in the browser as a data: picture,
// which the postcard page allows and the window does not, so a caller can pass
// the address of a served strip instead.
export const POSTCARD_PART_03_LETTERS = `  const cityStrip = name =>
    skyline(name.length * 31 + 7, 'letters', { w: 130, h: 34, ground: 0, bare: true, still: true, tall: .5 }).toDataURL()

  function letterRows(name) {
    if (name.includes(' ')) return [name]
    if (!/[-_]/.test(name) && name.length > 11) {
      const half = Math.ceil(name.length / 2)
      return [name.slice(0, half), name.slice(half)]
    }
    const rows = []
    for (const part of name.match(/[^-_]*[-_]|[^-_]+$/g)) {
      const last = rows.length - 1
      if (last >= 0 && (rows[last] + part).length <= 8) rows[last] += part
      else rows.push(part)
    }
    return rows
  }

  function letters(name, box = 84, most = 34, strip = cityStrip(name)) {
    const rows = letterRows(name)
    const size = Math.min(most, box / Math.max(...rows.map(x => wide(x) + x.length * .04)), 92 / rows.length)
    const ll = el('ll')
    ll.style.fontSize = size + 'cqw'
    ll.setAttribute('role', 'img')
    ll.setAttribute('aria-label', name)
    let i = 0
    for (const row of rows) {
      const line = el(), edge = el('o', undefined, 'p'), fill = el('f', undefined, 'p')
      for (const ch of row) {
        const shown = ch === ' ' ? '\\u00a0' : ch
        const face = el('', shown, 'b'), holder = at(el('', undefined, 'span'), i)
        face.style.backgroundImage = 'url(' + strip + ')'
        face.style.backgroundPosition = -i * .55 + 'em 0'
        holder.append(face)
        edge.append(at(el('', shown, 'span'), i))
        fill.append(holder)
        i++
      }
      line.append(edge, fill)
      ll.append(line)
    }
    return ll
  }

`
