// The pixel city. Each sky is [top, bottom, near buildings, far buildings, lamp].
// Options: w, h (canvas pixels), ground (rows of snow), tall (building height),
// clear (no sky), bare (no snow), still (every window already lit).
export const POSTCARD_PART_02_SKYLINE = `  const SKY = {
    night: ['#08111e', '#2a5a86', '#06101c', '#0f2740', '#f3d27a'],
    dusk: ['#712413', '#e08a4a', '#2c0f0a', '#4d1a10', '#ffe2a0'],
    teal: ['#184b46', '#94c7bc', '#0b2a27', '#123a36', '#fff0b8'],
    letters: ['#c8482a', '#f0c95f', '#712413', '#ad3f25', '#fff0b8'],
    blue: ['#0f1d28', '#3f6b84', '#0a141c', '#152733', '#f0c95f'],
  }

  function skyline(seed, sky, o = {}) {
    const c = el('bg', undefined, 'canvas')
    const W = c.width = o.w || 100, H = c.height = o.h || 140
    const g = c.getContext('2d'), r = rand(seed), [a, b, near, far, lamp] = SKY[sky]
    c.setAttribute('aria-hidden', 'true')
    if (!o.clear) for (let y = 0; y < H; y += 4) {
      g.fillStyle = mix(a, b, Math.min(1, y / (H * .82)))
      g.fillRect(0, y, W, 4)
    }
    const wins = [], ground = H - (o.ground ?? 8), tall = o.tall ?? 1
    if (sky !== 'teal' && sky !== 'letters' && !o.clear) {
      g.fillStyle = 'rgba(255,249,232,.8)'
      for (let i = 0; i < 26; i++) g.fillRect(r() * W | 0, H * .3 + r() * H * .3 | 0, 1, 1)
    }
    for (const [fill, lo, hi, front] of [[far, 26, 52, 0], [near, 12, 38, 1]]) for (let x = -5; x < W;) {
      const w = 9 + (r() * 12 | 0), h = (lo + r() * (hi - lo)) * tall | 0, top = ground - h
      g.fillStyle = fill
      g.fillRect(x, top, w, H - top)
      if (r() > .55) g.fillRect(x + (w >> 1), top - 6, 1, 6)
      else if (r() > .5) g.fillRect(x + 2, top - 3, 4, 3)
      g.fillStyle = 'rgba(255,249,232,.9)'
      g.fillRect(x, top, w, 1)
      if (front) for (let y = top + 4; y < ground - 2; y += 5) for (let q = x + 2; q < x + w - 2; q += 4) if (r() > .4) wins.push([q, y])
      x += w + (r() > .8 ? 3 : 1)
    }
    if (!o.bare) {
      g.fillStyle = '#eef0e2'
      g.fillRect(0, ground, W, H - ground)
      g.fillStyle = '#c9d3c6'
      for (let i = 0; i < 24; i++) g.fillRect(r() * W | 0, ground + 1 + r() * (H - ground) | 0, 2, 1)
    }
    wins.sort(() => r() - .5)
    lightWindows(c, g, wins, lamp, calm || o.still)
    return c
  }

  // The windows come on a few at a time, or all at once when nothing should move.
  function lightWindows(c, g, wins, lamp, atOnce) {
    const lit = n => {
      g.fillStyle = lamp
      for (const [x, y] of wins.splice(0, n)) g.fillRect(x, y, 2, 2)
    }
    if (atOnce) { lit(wins.length); return }
    const step = Math.max(1, Math.ceil(wins.length / 60))
    let turns = 0
    const go = () => {
      if (!wins.length || (!c.isConnected && turns > 5)) return
      turns++
      lit(step)
      setTimeout(go, 40)
    }
    setTimeout(go, 500)
  }

`
