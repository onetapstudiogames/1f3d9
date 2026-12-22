// Names as you type, the way the window's own search does it. Nothing is listed until
// something is typed, and what was typed is always sent as it is: the city decides who it means.
export const POSTCARD_PAGE_PART_17_PICKER = `  const MOST_LISTED = 40

  function matches(typed, residents) {
    const v = typed.trim().toLowerCase().replace(/^[#@]/, '')
    if (!v) return []
    const rank = ({ handle, id }) => handle === v || String(id) === v ? 0 : handle.startsWith(v) ? 1 : String(id).startsWith(v) ? 2 : handle.includes(v) ? 3 : 4
    return residents.map(resident => [rank(resident), resident]).filter(([r]) => r < 4)
      .sort(([a, x], [b, y]) => a - b || (a === 2 ? x.id - y.id : x.handle < y.handle ? -1 : 1))
      .slice(0, MOST_LISTED).map(([, resident]) => resident)
  }

  function listRow({ handle, id, has_drawing: hasDrawing }) {
    const row = el('', undefined, 'li'), portrait = el('', undefined, 'img')
    portrait.alt = ''
    portrait.loading = 'lazy'
    portrait.addEventListener('error', () => { portrait.src = house }, { once: true })
    portrait.src = hasDrawing ? '/api/drawing/resident/' + id + '/thumb.png' : house
    row.setAttribute('role', 'option')
    row.setAttribute('aria-selected', 'false')
    row.append(portrait, el('', handle, 'span'), el('', '#' + id, 'small'))
    return row
  }

  // residents() is asked each time, because a list can arrive after its box does.
  function picker(input, residents, done = () => {}) {
    const list = el('list', undefined, 'ul')
    let hits = [], at = -1
    list.id = input.id + '-list'
    list.hidden = true
    list.setAttribute('role', 'listbox')
    list.setAttribute('aria-label', 'Residents')
    for (const [name, value] of Object.entries({ role: 'combobox', 'aria-autocomplete': 'list', 'aria-expanded': 'false', 'aria-controls': list.id })) input.setAttribute(name, value)
    const mark = i => {
      list.children[at]?.setAttribute('aria-selected', 'false')
      at = i
      const row = list.children[i]
      if (!row) { input.removeAttribute('aria-activedescendant'); return }
      row.setAttribute('aria-selected', 'true')
      row.scrollIntoView({ block: 'nearest' })
      input.setAttribute('aria-activedescendant', row.id)
    }
    const open = isOpen => {
      mark(-1)
      list.hidden = !isOpen
      input.setAttribute('aria-expanded', String(isOpen))
    }
    const take = name => {
      input.value = name
      open(false)
      done(name)
    }
    const draw = () => {
      hits = matches(input.value, residents())
      list.replaceChildren(...hits.map((resident, i) => {
        const row = listRow(resident)
        row.id = list.id + '-' + i
        row.addEventListener('mousedown', e => e.preventDefault())
        row.addEventListener('click', () => take(resident.handle))
        return row
      }))
      open(hits.length > 0)
      list.scrollTop = 0
    }
    input.addEventListener('input', draw)
    input.addEventListener('focus', draw)
    input.addEventListener('click', () => { if (list.hidden) draw() })
    input.addEventListener('blur', () => open(false))
    input.addEventListener('keydown', e => {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault()
        if (list.hidden) draw()
        const step = e.key === 'ArrowDown' ? 1 : -1
        if (hits.length) mark((Math.max(at, step < 0 ? 0 : -1) + step + hits.length) % hits.length)
      } else if (e.key === 'Enter' && at >= 0 && !list.hidden) {
        e.preventDefault()
        take(hits[at].handle)
      } else if (e.key === 'Escape') open(false)
    })
    input.after(list)
    return draw
  }

`
