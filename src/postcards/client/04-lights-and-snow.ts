// stringLights(width) returns the string of bulbs as an svg. It is built node by
// node because the pages allow no inline style, which rules out markup strings.
// snow(canvas, showing) keeps snow falling on a canvas its caller has sized;
// showing() can pause it.
export const POSTCARD_PART_04_LIGHTS_AND_SNOW = `  function svgEl(tag, attributes) {
    const e = document.createElementNS('http://www.w3.org/2000/svg', tag)
    for (const [name, value] of Object.entries(attributes)) e.setAttribute(name, value)
    return e
  }

  function bulb(x, y, k) {
    const fill = ['#c0392b', '#f3d27a', '#7fd0a0', '#a9c8e4'][k % 4], g = svgEl('g', { class: 'bulb' })
    g.style.animationDelay = -(k % 4 * .4) + 's'
    g.append(
      svgEl('circle', { cx: x, cy: y + 6, r: 9, fill, opacity: .28 }),
      svgEl('rect', { x: x - 2, y: y - 1, width: 4, height: 4, fill: '#06101c' }),
      svgEl('rect', { x: x - 3.5, y: y + 2, width: 7, height: 8, fill }),
    )
    return g
  }

  function stringLights(width) {
    const loops = Math.max(3, Math.round(width / 118)), step = width / loops, bulbs = []
    let d = 'M0 3'
    for (let i = 0; i < loops; i++) {
      const x = i * step
      d += 'Q' + (x + step / 2) + ' 27 ' + (x + step) + ' 3'
      for (const t of [.1, .3, .5, .7, .9]) {
        bulbs.push(bulb(x + step * t, 3 * (1 - t) ** 2 + 54 * t * (1 - t) + 3 * t * t, bulbs.length))
      }
    }
    const svg = svgEl('svg', { viewBox: '0 0 ' + width + ' 40', preserveAspectRatio: 'none', 'aria-hidden': 'true' })
    svg.append(svgEl('path', { d, fill: 'none', stroke: '#06101c', 'stroke-width': 3 }), ...bulbs)
    return svg
  }

  function snow(c, showing = () => true) {
    if (calm) return
    const g = c.getContext('2d')
    let flakes = []
    const fit = () => {
      c.width = (c.clientWidth || innerWidth) / 3 | 0
      c.height = (c.clientHeight || innerHeight) / 3 | 0
      flakes = Array.from({ length: Math.min(70, c.width * c.height / 700 | 0) }, () =>
        [Math.random() * c.width, Math.random() * c.height, .12 + Math.random() * .3, Math.random() * 6])
    }
    const fall = t => {
      requestAnimationFrame(fall)
      if (!showing()) return
      g.clearRect(0, 0, c.width, c.height)
      g.fillStyle = 'rgba(255,249,232,.75)'
      for (const s of flakes) {
        s[1] += s[2]
        s[0] += Math.sin(t / 1400 + s[3]) * .09
        if (s[1] > c.height) { s[1] = -1; s[0] = Math.random() * c.width }
        g.fillRect(s[0] | 0, s[1] | 0, 1, 1)
      }
    }
    fit()
    addEventListener('resize', fit)
    requestAnimationFrame(fall)
  }

`
