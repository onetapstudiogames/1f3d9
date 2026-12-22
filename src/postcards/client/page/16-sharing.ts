// Share, Save and Copy link: the same buttons on the sheet, the "Hi from" card and the last
// card. A phone opens its share menu only straight from a tap, so the picture is finished first
// and the buttons that need it wait for it.
export const POSTCARD_PAGE_PART_16_SHARING = `  const fonts = Promise.all(['900 40px "Postcard Block"', '700 40px "Postcard Block"', '400 40px "Postcard Hand"']
    .map(font => document.fonts.load(font))).catch(() => {})

  // The finished pictures of the open postcard, by card, so that none is drawn twice.
  const shots = new Map()

  function shot(i) {
    if (!shots.has(i)) shots.set(i, finishShot(who, deck[i]))
    return shots.get(i)
  }

  async function finishShot(p, build) {
    await fonts
    if (p !== who) throw new Error('another postcard is open')
    // Not toBlob: the browser puts that off until it is idle, which on a busy phone can take seconds.
    const bytes = Uint8Array.from(atob(picture(p, build).toDataURL('image/png').split(',')[1]), sign => sign.charCodeAt(0))
    if (!bytes.length) throw new Error('the picture could not be made')
    const blob = new Blob([bytes], { type: 'image/png' })
    return { file: new File([blob], p.h + '-postcard-' + YEAR + '.png', { type: 'image/png' }), url: URL.createObjectURL(blob) }
  }

  function forgetShots() {
    for (const made of shots.values()) made.then(({ url }) => URL.revokeObjectURL(url), () => {})
    shots.clear()
  }

  function action(text, act) {
    const button = el('btn', text, 'button')
    button.type = 'button'
    button.addEventListener('click', act)
    return button
  }

  async function copyLink(link) {
    try {
      await navigator.clipboard.writeText(link)
      toast('Link copied.')
    } catch {
      toast(link, 8000)
    }
  }

  function save({ file, url }) {
    const a = el('', undefined, 'a')
    a.href = url
    a.download = file.name
    a.click()
    toast('Saved!')
  }

  function openShareMenu(made, name, link) {
    const words = { text: name + "'s " + YEAR + ' in the city', url: link }, whole = made && { files: [made.file], ...words }
    navigator.share(whole && navigator.canShare?.(whole) ? whole : words).catch(error => {
      if (error.name !== 'AbortError') toast("That didn't open. Try Save or Copy link.")
    })
  }

  // Fills box with the buttons for card i, and settles once its picture is ready.
  async function sharing(box, i) {
    const name = who.h, link = SITE + '/postcards/' + name
    let made = null
    const shareIt = navigator.share && action('Share', () => openShareMenu(made, name, link))
    const saveIt = action('Save', () => save(made))
    saveIt.disabled = true
    if (shareIt) shareIt.disabled = true
    box.append(...(shareIt ? [shareIt] : []), saveIt, action('Copy link', () => copyLink(link)))
    try {
      made = await shot(i)
      saveIt.disabled = false
    } catch {
      shots.delete(i)
    }
    if (shareIt) shareIt.disabled = false
  }

  async function openSheet() {
    const p = who, i = now, acts = el('acts')
    $('share').disabled = true
    await sharing(acts, i)
    const made = await shots.get(i)
    $('share').disabled = false
    if (p !== who || i !== now) return
    if (!made) { toast("The picture didn't work. Try again."); return }
    $('shot').src = made.url
    $('shot').alt = p.h + "'s postcard"
    $('sheetacts').replaceChildren(...acts.children)
    $('show').inert = true
    $('sheet').hidden = false
    $('sheetacts').firstChild.focus({ preventScroll: true })
  }

  function closeSheet() {
    $('sheet').hidden = true
    $('show').inert = false
    $('share').focus({ preventScroll: true })
  }

`
