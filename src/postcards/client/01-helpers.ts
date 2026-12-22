// Small helpers every postcard drawing uses. calm is let, not const: the page
// turns it on for a moment while it draws a finished card into a picture.
export const POSTCARD_PART_01_HELPERS = `  let calm = matchMedia('(prefers-reduced-motion: reduce)').matches

  function el(cls, text, tag = 'div') {
    const e = document.createElement(tag)
    if (cls) e.className = cls
    if (text !== undefined) e.textContent = text
    return e
  }

  function at(e, i) {
    e.style.setProperty('--i', i)
    return e
  }

  function txt(...kids) {
    const e = el('txt')
    e.append(...kids)
    return e
  }

  // Draws without the graphics chip. On Android that chip can stall on these small pictures for
  // ten seconds, and every picture it holds is lost when the browser has to restart it.
  const brush = canvas => canvas.getContext('2d', { willReadFrequently: true })

  // The same seed always draws the same city.
  const rand = seed => () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296

  // About how wide a word is in capitals, in ems of the block font.
  const wide = text => [...text.toUpperCase()].reduce((sum, c) =>
    sum + (c === 'W' ? .84 : c === 'M' ? .78 : "I1-.'!:".includes(c) ? .34 : .6), 0)

  function mix(a, b, t) {
    const parts = s => [1, 3, 5].map(i => parseInt(s.slice(i, i + 2), 16))
    const x = parts(a), y = parts(b)
    return 'rgb(' + x.map((v, i) => Math.round(v + (y[i] - v) * t)).join() + ')'
  }

`
