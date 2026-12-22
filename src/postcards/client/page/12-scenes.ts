// The moving pictures behind the cards. Each is a small canvas: the building that grows with
// the words, the wall with a window for every day, the stairs, the pile of crates, the mailbox.
export const POSTCARD_PAGE_PART_12_SCENES = `  function scene(paint) {
    const c = el('bg', undefined, 'canvas')
    c.width = 100
    c.height = 140
    c.setAttribute('aria-hidden', 'true')
    const g = c.getContext('2d')
    paint(g, (color, x, y, w, h) => { g.fillStyle = color; g.fillRect(x, y, w, h) }, c)
    return c
  }

  // One building, taller the more it wrote, and never so tall that its mast reaches the words. The skyline behind it keeps lighting up.
  function tower(words, seed) {
    const behind = skyline(seed, 'blue'), r = rand(seed + 3)
    const floors = Math.max(2, Math.min(10, Math.round(Math.log2(words + 2) * .66) - 2))
    const rows = Array.from({ length: floors }, () => Array.from({ length: 6 }, () => r() > .3))
    return scene((g, box, c) => {
      const draw = n => {
        g.clearRect(0, 0, 100, 140)
        g.drawImage(behind, 0, 0)
        for (let f = 0; f < n; f++) {
          const y = 132 - (f + 1) * 5
          box(f % 2 ? '#ad3f25' : '#9b3720', 34, y, 32, 5)
          rows[f].forEach((on, i) => box(on ? '#f0c95f' : '#4d1a10', 36 + i * 5, y + 1, 3, 3))
        }
        const roof = 132 - n * 5
        box('#fff9e8', 32, roof - 1, 36, 2)
        if (n === floors) { box('#06101c', 49, roof - 11, 2, 10); box('#f0c95f', 48, roof - 13, 4, 3) }
      }
      if (calm) { draw(floors); return }
      let n = 0
      const up = () => {
        n = Math.min(floors, n + 1)
        draw(n)
        if (c.isConnected) setTimeout(up, n < floors ? 1500 / floors : 300)
      }
      draw(0)
      setTimeout(up, 520)
    })
  }

  // One window for every day from August 12 to December 21, lit on the days it did something.
  function calendar(cal, seed) {
    const DAYS = 132, X = 14, Y = 62
    const on = [...cal].flatMap(hex => [1, 2, 4, 8].map(bit => (parseInt(hex, 16) & bit) > 0))
    return scene((g, box) => {
      const pane = (i, lit) => box(lit ? '#f3d27a' : '#0b1d31', X + i % 12 * 6 + 1, Y + (i / 12 | 0) * 6, 4, 4)
      g.drawImage(skyline(seed + 21, 'night', { still: true, tall: .7 }), 0, 0)
      box('#06101c', X - 5, Y - 5, 82, 80)
      box('#17406a', X - 4, Y - 4, 80, 78)
      box('#fff9e8', X - 6, Y - 6, 84, 2)
      for (let i = 0; i < DAYS; i++) pane(i, calm && on[i])
      if (calm) return
      let i = 0
      const go = () => {
        for (let k = 0; k < 2 && i < DAYS; k++, i++) pane(i, on[i])
        if (i < DAYS) setTimeout(go, 26)
      }
      setTimeout(go, 600)
    })
  }

  // Its own little face climbs.
  function stairs(name) {
    const climber = face(name)
    return scene((g, box, c) => {
      let t = 0
      const draw = () => {
        const slide = calm ? 0 : t % 12, hop = calm ? 0 : Math.abs(Math.sin(t / 12 * Math.PI)) * 5
        box('#712413', 0, 0, 100, 140)
        for (let y = 0; y < 140; y += 6) box('#8a3019', 0, y, 100, 1)
        for (let i = -1; i < 12; i++) {
          const x = i * 12 - slide, y = 138 - i * 6 + slide / 2
          box('#2c0f0a', x, y, 13, 140)
          box('#f0c95f', x, y, 12, 1)
        }
        g.imageSmoothingEnabled = false
        box('#fff9e8', 43, 95 - hop, 18, 18)
        box('#94c7bc', 44, 96 - hop, 16, 16)
        g.drawImage(climber, 44, 96 - hop, 16, 16)
      }
      draw()
      if (calm) return
      const go = () => {
        t += .5
        draw()
        if (c.isConnected || t < 20) setTimeout(go, 33)
      }
      setTimeout(go, 700)
    })
  }

  // Crates drop in and pile up, always onto one of the lower stacks.
  function crates(made, seed) {
    const r = rand(seed), top = Array(10).fill(131), pile = []
    const all = Math.max(6, Math.min(72, Math.round(Math.sqrt(made) * 4)))
    for (let i = 0; i < all; i++) {
      let stack = r() * 10 | 0
      for (let z = 0; z < 4; z++) {
        const other = r() * 10 | 0
        if (top[other] > top[stack]) stack = other
      }
      top[stack] -= 10
      pile.push([stack * 10, top[stack], r() * 4 | 0])
    }
    return scene((g, box) => {
      const behind = skyline(seed + 22, 'teal', { still: true, tall: .6 }), t0 = performance.now() + 500
      const crate = (x, y, k) => {
        box('#2c0f0a', x, y, 10, 10)
        box(['#ad3f25', '#f0c95f', '#fff9e8', '#94c7bc'][k], x + 1, y + 1, 8, 8)
        box('#2c0f0a', x + 4, y + 1, 2, 8)
        box('#2c0f0a', x + 1, y + 4, 8, 1)
      }
      const draw = t => {
        let falling = false
        g.drawImage(behind, 0, 0)
        pile.forEach(([x, y, k], i) => {
          const age = calm ? 9e9 : t - t0 - i * 28
          if (age < 0) { falling = true; return }
          const fallen = Math.min(y, -10 + age * age * .0012)
          if (fallen < y) falling = true
          crate(x, fallen | 0, k)
        })
        if (falling) requestAnimationFrame(draw)
      }
      draw(calm ? 0 : t0 - 1)
    })
  }

  function mailbox() {
    const c = el('box', undefined, 'canvas'), g = c.getContext('2d')
    c.width = 30
    c.height = 34
    c.setAttribute('aria-hidden', 'true')
    for (const [x, y, w, h, color] of [
      [3, 6, 24, 24, '#06101c'], [6, 3, 18, 4, '#06101c'], [4, 7, 22, 22, '#ad3f25'], [7, 4, 16, 4, '#c5482b'],
      [6, 11, 18, 4, '#06101c'], [6, 10, 18, 1, '#712413'], [9, 19, 12, 5, '#fff9e8'], [11, 21, 8, 1, '#15231d'],
      [5, 30, 4, 4, '#06101c'], [21, 30, 4, 4, '#06101c'],
    ]) {
      g.fillStyle = color
      g.fillRect(x, y, w, h)
    }
    return c
  }

`
