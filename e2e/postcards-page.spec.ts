import { expect, test, type Page } from '@playwright/test'

// Decision 228: the yearly postcard's page in a real browser, with the real numbers file.
// The names, first notes and portraits are pretend (e2e/helpers/oauth-test-server/postcards.ts).

const NAMES_PATH = '/api/postcards/2026'
const CITY_LIST = /\/api\/window\?view=directory$/u
const EVERY_CARD_MS = 240_000

type Name = Readonly<{ id: number; handle: string }>

async function serverDay(page: Page, date: string | null): Promise<void> {
  const response = await page.request.post('/__e2e/season-date', { data: { date } })
  expect(response.ok()).toBe(true)
}

async function everyName(page: Page): Promise<readonly Name[]> {
  return (await (await page.request.get(NAMES_PATH)).json() as { residents: readonly Name[] }).residents
}

/** The page's policy refusals and errors, and anything it asks of another site. */
function watch(page: Page): readonly string[] {
  const problems: string[] = []
  page.on('console', message => { if (/Content Security Policy|Refused to/iu.test(message.text())) problems.push(message.text()) })
  page.on('pageerror', error => problems.push(error.message))
  page.on('request', request => {
    if (!/^(?:blob|data):/u.test(request.url()) && new URL(request.url()).origin !== new URL(page.url()).origin && page.url() !== 'about:blank') problems.push(request.url())
  })
  return problems
}

/** Every small picture on the page keeps away from the graphics chip, which stalls and forgets them on Android. */
const chipDrawn = (page: Page) => page.evaluate(() =>
  [...document.querySelectorAll('canvas')].filter(canvas => !canvas.getContext('2d')!.getContextAttributes().willReadFrequently).length)

const heading = (page: Page) => page.locator('#table .card:not(.gone) h2')
const credit = (page: Page) => page.getByRole('heading', { name: 'One left. Who gets it?' })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

/** Opens a shared link and waits for the city's own list too, which brings the credit card. */
async function openWithCity(page: Page, handle: string): Promise<void> {
  const city = page.waitForResponse(CITY_LIST)
  await page.goto(`/postcards/${handle}`)
  await city
  await expect(heading(page)).toBeVisible()
}

async function goToCredit(page: Page): Promise<void> {
  for (let i = 0; i < 25 && !await credit(page).isVisible(); i += 1) await page.keyboard.press('ArrowRight')
  await expect(credit(page)).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await serverDay(page, '2026-12-23')
  const names = await everyName(page)
  await page.route(CITY_LIST, route => route.fulfill({
    json: { places: [], residents: names.map(({ id, handle }) => ({ type: 'resident', id, handle })) },
  }))
  await page.addInitScript(() => {
    const seen = window as unknown as { copied: string[]; shared: unknown[] }
    Object.assign(seen, { copied: [], shared: [] })
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async (text: string) => { seen.copied.push(text) } } })
    Object.defineProperty(navigator, 'canShare', { value: (data: ShareData) => Boolean(data.files) })
    Object.defineProperty(navigator, 'share', {
      value: async ({ files, text, url }: ShareData) => {
        seen.shared.push({ files: files?.map(file => [file.name, file.type]), text, url, fromTap: navigator.userActivation.isActive })
      },
    })
  })
})

test.afterEach(async ({ page }) => { await serverDay(page, null) })

/** Holds what matches back until the returned function lets it through. */
async function hold(page: Page, what: RegExp): Promise<() => void> {
  let release = () => {}
  const held = new Promise<void>(done => { release = done })
  await page.route(what, async route => {
    await held
    await route.fallback()
  })
  return release
}

for (const [width, height] of [[390, 780], [320, 640]] as const) {
  test(`every card of every resident has a heading and fits at ${width} wide`, async ({ page }) => {
    test.setTimeout(EVERY_CARD_MS)
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const names = await everyName(page)
    const city = page.waitForResponse(CITY_LIST)
    await page.goto('/postcards')
    await city
    expect(await page.evaluate(() => [...document.querySelectorAll('#start *')]
      .filter(part => part.getBoundingClientRect().right > innerWidth).map(part => part.id || part.tagName))).toEqual([])
    await page.evaluate(() => Promise.all(['900 40px "Postcard Block"', '700 40px "Postcard Block"', '400 40px "Postcard Hand"'].map(font => document.fonts.load(font))))
    const { cards, problems } = await page.evaluate(async handles => {
      const TEXT = '.h,.k,.s,.n,.big,.ll,.sg,.bz,.neon,.tag,.note,.facts div,.receipt,.lane b,.lane small,.house em,.plate,.strip,.floor,.by,.say1,.fine,.btn,.nah,.month,.stamp'
      const BELOW_THE_TEXT = '.road,.lift,.house em,.acts.end,.printer,.facts,.panel,.signs,.shop'
      const at = <T extends Element>(selector: string) => document.querySelector<T & HTMLElement>(selector)!
      const problems: string[] = []
      let cards = 0
      const check = (card: HTMLElement, name: string) => {
        const say = (what: string, text: string | null) => problems.push(`${name}: ${what}: ${text?.slice(0, 60)}`)
        card.style.rotate = '0deg'
        if (!card.querySelector('h2')) say('no heading', card.textContent)
        for (const side of card.querySelectorAll<HTMLElement>('.side')) {
          side.style.transform = 'none'
          const face = side.querySelector<HTMLElement>('.pic') ?? side
          const edge = face.getBoundingClientRect()
          for (const part of face.querySelectorAll<HTMLElement>(TEXT)) {
            const box = part.getBoundingClientRect()
            const isOver = box.right > edge.right + 2 || box.left < edge.left - 2 || box.bottom > edge.bottom + 2 || box.top < edge.top - 2
            // The big letters are drawn by the page, and the stamp hangs over the corner on purpose.
            if (isOver || (!part.matches('.ll,.stamp') && part.scrollWidth > part.clientWidth + 2)) say(`runs off (${part.className})`, part.textContent)
          }
          for (const name of face.querySelectorAll('.neon, .tag')) {
            if (parseFloat(getComputedStyle(name).fontSize) < edge.width * .03) say('too small to read', name.textContent)
          }
          const text = face.querySelector('.txt')
          const below = face.querySelector(BELOW_THE_TEXT)
          if (text && below && text.getBoundingClientRect().bottom > below.getBoundingClientRect().top + 2) say('overlaps', text.textContent)
        }
      }
      for (const handle of handles) {
        at<HTMLInputElement>('#who').value = handle
        at<HTMLFormElement>('#form').requestSubmit()
        const start = performance.now()
        while (at('#show').hidden && performance.now() - start < 10_000) await new Promise(done => setTimeout(done))
        if (at('#show').hidden) { problems.push(`${handle} did not open`); continue }
        const total = at('#bars').children.length
        for (let i = 0; i < total; i += 1) {
          if (i) at('#next').click()
          cards += 1
          check(at('#table .card'), `${handle} card ${i + 1}`)
        }
        at('#next').click()
      }
      return { cards, problems }
    }, names.map(({ handle }) => handle))
    expect(problems.slice(0, 40)).toEqual([])
    expect(cards).toBeGreaterThan(names.length * 4)
  })
}

test('a visit: a name from the list, the keys, a picture shared from a tap, and the link', async ({ page }) => {
  const problems = watch(page)
  const [first] = await everyName(page)
  await page.goto('/postcards')
  const who = page.getByRole('combobox', { name: "Who's your resident?" })
  await who.click()
  await expect(page.locator('#who-list')).toBeHidden()
  await who.pressSequentially(first!.handle)
  await expect(page.locator('#who-list')).toBeVisible()
  await page.keyboard.press('ArrowDown')
  await page.keyboard.press('Enter')
  await expect(heading(page)).toHaveText('Greetings from')
  await expect(page).toHaveURL(new RegExp(`/postcards/${first!.handle}$`, 'u'))
  await expect(page).toHaveTitle(`${first!.handle}'s 2026 postcard from the city`)

  await page.keyboard.press('ArrowRight')
  await expect(heading(page)).not.toHaveText('Greetings from')
  await page.keyboard.press('ArrowLeft')
  await expect(heading(page)).toHaveText('Greetings from')

  await button(page, 'Share').click()
  const sheet = page.getByRole('dialog', { name: 'Share this postcard' })
  await expect(sheet.getByRole('button', { name: 'Share', exact: true })).toBeFocused()
  await sheet.getByRole('button', { name: 'Share', exact: true }).click()
  await sheet.getByRole('button', { name: 'Copy link', exact: true }).click()
  await expect(page.locator('#toast')).toHaveText('Link copied.')
  const link = `https://1f3d9.com/postcards/${first!.handle}`
  expect(await page.evaluate(() => {
    const { shared, copied } = window as unknown as { shared: unknown[]; copied: string[] }
    return { shared, copied }
  })).toEqual({
    shared: [{ files: [[`${first!.handle}-postcard-2026.png`, 'image/png']], text: `${first!.handle}'s 2026 in the city`, url: link, fromTap: true }],
    copied: [link],
  })
  const download = page.waitForEvent('download')
  await sheet.getByRole('button', { name: 'Save', exact: true }).click()
  expect((await download).suggestedFilename()).toBe(`${first!.handle}-postcard-2026.png`)
  await page.keyboard.press('Escape')
  await expect(sheet).toBeHidden()
  await expect(button(page, 'Share')).toBeFocused()
  expect(problems).toEqual([])
})

for (const [width, height] of [[844, 390], [390, 664]] as const) {
  test(`the share sheet says what it did where it can be read, and closes, at ${width} by ${height}`, async ({ page }) => {
    const [first] = await everyName(page)
    await page.setViewportSize({ width, height })
    await page.goto(`/postcards/${first!.handle}`)
    await button(page, 'Share').click()
    const sheet = page.getByRole('dialog', { name: 'Share this postcard' })
    await sheet.getByRole('button', { name: 'Copy link', exact: true }).click()
    await expect(page.locator('#toast')).toHaveText('Link copied.')
    expect(await page.evaluate(() => {
      const toast = document.querySelector('#toast')!, { left, right, top, bottom } = toast.getBoundingClientRect()
      const isOnTop = document.elementFromPoint((left + right) / 2, (top + bottom) / 2) === toast
      const covered = [...document.querySelectorAll('#sheet button')].filter(under => {
        const box = under.getBoundingClientRect()
        return box.left < right && box.right > left && box.top < bottom && box.bottom > top
      })
      return { isOnTop, covered: covered.map(under => under.textContent) }
    })).toEqual({ isOnTop: true, covered: [] })
    await sheet.getByRole('button', { name: 'Close', exact: true }).click()
    await expect(sheet).toBeHidden()
  })
}

test('the city\'s two fonts draw every Latin Extended-A letter themselves', async ({ page }) => {
  await page.goto('/postcards')
  expect(await page.evaluate(async () => {
    const pen = document.createElement('canvas').getContext('2d')!
    const missing: string[] = []
    for (const font of ['900 40px "Postcard Block"', '400 40px "Postcard Hand"']) {
      await document.fonts.load(font)
      const wide = (letter: string, fallback: string) => {
        pen.font = `${font}, ${fallback}`
        return pen.measureText(letter).width
      }
      for (let code = 0x100; code < 0x17f; code += 1) {
        const letter = String.fromCharCode(code)
        if (wide(letter, 'monospace') !== wide(letter, 'serif')) missing.push(`${font} ${letter}`)
      }
    }
    return missing
  })).toEqual([])
})

test('the shared picture keeps the hardest names on the card', async ({ page }) => {
  test.setTimeout(EVERY_CARD_MS)
  const byRoom = new Map<string, string>()
  for (const { handle } of await everyName(page)) {
    if (byRoom.size === 4) break
    const { room } = await (await page.request.get(`${NAMES_PATH}/${handle}`)).json() as { room: readonly [string, number] | null }
    if (room) byRoom.set(room[0], handle)
  }
  expect(byRoom.size).toBe(4)
  await page.addInitScript(() => {
    const over: string[] = []
    Object.assign(window, { over })
    // A browser with no idle moment never answers toBlob, so the picture must not wait for it.
    HTMLCanvasElement.prototype.toBlob = () => {}
    const { fillText } = CanvasRenderingContext2D.prototype
    CanvasRenderingContext2D.prototype.fillText = function (text, x, y) {
      const wide = this.measureText(text).width
      const right = this.textAlign === 'right' ? x : this.textAlign === 'center' ? x + wide / 2 : x + wide
      // 1044 is the card's edge in the picture; a letter's shadow may touch it.
      if (this.canvas.width === 1080 && (right > 1050 || right - wide < 36 || y > 1620)) over.push(text)
      fillText.call(this, text, x, y)
    }
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const handle of byRoom.values()) {
    await page.goto(`/postcards/${handle}`)
    await expect(heading(page)).toBeVisible()
    const share = button(page, 'Share')
    for (let shared = 0; shared < 25 && await heading(page).textContent() !== 'Hi from'; shared += 1) {
      await share.click()
      await expect(page.getByRole('dialog', { name: 'Share this postcard' })).toBeVisible()
      await page.keyboard.press('Escape')
      await page.keyboard.press('ArrowRight')
    }
    expect(await page.evaluate(() => (window as unknown as { over: string[] }).over), handle).toEqual([])
  }
})

test('no card is drawn with the graphics chip, which stalls and forgets pictures on Android', async ({ page }) => {
  const busiest = (await everyName(page)).find(({ handle }) => handle === 'ferro')!
  await openWithCity(page, busiest.handle)
  const total = await page.locator('#bars i').count()
  for (let card = 1; card <= total; card += 1) {
    await expect(page.locator('#bars i.on')).toHaveCount(card)
    expect(await page.locator('canvas').count()).toBeGreaterThan(1)
    expect(await chipDrawn(page), `card ${card}`).toBe(0)
    await page.keyboard.press('ArrowRight')
  }
})

test('the free credit: every answer is said in its own words, and No thanks goes to the end', async ({ page }) => {
  const [first, second] = await everyName(page)
  const already = 'You already sent one today. You can send another after midnight UTC.'
  const answers = [
    { status: 429, json: { error: already } },
    { status: 500, body: 'no answer' },
    { status: 201, json: { sent: true, resident: second!.handle } },
  ]
  const sent: unknown[] = []
  await page.route('**/api/postcards/credit', async route => {
    sent.push(route.request().postDataJSON())
    await route.fulfill(answers[sent.length - 1]!)
  })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openWithCity(page, first!.handle)
  await goToCredit(page)

  const send = button(page, 'Send a free credit')
  const toast = page.locator('#toast')
  await send.click()
  await expect(toast).toHaveText('Type a name or number first.')
  await page.locator('#gift').fill(`#${second!.id}`)
  await page.keyboard.press('Escape')
  await send.click()
  await expect(toast).toHaveText(already)
  await send.click()
  await expect(toast).toHaveText("We couldn't tell if that went through. Try again. It can't send twice in one day.")
  await send.click()
  await expect(page.getByRole('heading', { name: 'On its way!' })).toBeVisible()
  // The refusal before it is gone at once, so it never sits under the good news.
  expect(await toast.isHidden()).toBe(true)
  await expect(page.locator('#table .card')).toContainText(second!.handle)
  expect(sent).toEqual(Array.from({ length: 3 }, () => ({ resident: `#${second!.id}` })))

  await openWithCity(page, first!.handle)
  await goToCredit(page)
  await button(page, 'No thanks').click()
  await expect(page.getByRole('heading', { name: `That was ${first!.handle}'s 2026` })).toBeVisible()
})

test('a send reaches the city without saying whose postcard was open', async ({ page }) => {
  const [first, second] = await everyName(page)
  await openWithCity(page, first!.handle)
  await goToCredit(page)
  await page.locator('#gift').fill(second!.handle)
  await page.keyboard.press('Escape')
  const [request] = await Promise.all([page.waitForRequest('**/api/postcards/credit'), button(page, 'Send a free credit').click()])
  // The real route answers here, so its own check of where the send came from has passed.
  await expect(page.getByRole('heading', { name: 'On its way!' })).toBeVisible()
  const origin = new URL(page.url()).origin
  const { referer, origin: from } = await request.allHeaders()
  expect({ referer, from }).toEqual({ referer: `${origin}/postcards`, from: origin })
})

test('a send that answers after the visitor moved on says so, and changes no other card', async ({ page }) => {
  const [first, second] = await everyName(page)
  const waiting: (() => void)[] = []
  await page.route('**/api/postcards/credit', async route => {
    await new Promise<void>(answer => { waiting.push(answer) })
    await route.fulfill({ status: 201, json: { sent: true, resident: second!.handle } })
  })
  const errors: string[] = []
  page.on('pageerror', error => errors.push(error.message))
  const news = page.locator('#toast'), mailbox = page.locator('#table .box')
  const bars = page.locator('#bars i')
  const startSending = async (): Promise<() => Promise<void>> => {
    const already = waiting.length
    await goToCredit(page)
    await page.locator('#gift').fill(second!.handle)
    await page.keyboard.press('Escape')
    await button(page, 'Send a free credit').click()
    await expect.poll(() => waiting.length).toBe(already + 1)
    return async () => {
      waiting[already]!()
      await expect(news).toHaveText(`${second!.handle} gets one free credit.`)
      expect(await mailbox.count()).toBe(0)
    }
  }

  // On the next card of the same postcard. Going back shows what became of the send.
  await openWithCity(page, first!.handle)
  let answer = await startSending()
  await button(page, 'Next').click()
  const goodbye = page.getByRole('heading', { name: `That was ${first!.handle}'s 2026` })
  await expect(goodbye).toBeVisible()
  await answer()
  await expect(goodbye).toBeVisible()
  await button(page, 'Back').click()
  await expect(page.getByRole('heading', { name: 'On its way!' })).toBeVisible()

  // On another resident's postcard, which keeps its own cards.
  await openWithCity(page, first!.handle)
  answer = await startSending()
  await button(page, 'Next').click()
  await button(page, 'Another').click()
  await page.locator('#who').fill(second!.handle)
  await page.keyboard.press('Escape')
  await button(page, 'Open').click()
  await expect(heading(page)).toBeVisible()
  const total = await bars.count()
  await answer()
  await goToCredit(page)
  await button(page, 'Next').click()
  await expect(page.getByRole('heading', { name: `That was ${second!.handle}'s 2026` })).toBeVisible()
  await expect(button(page, 'Another')).toBeVisible()
  expect(await page.locator('#bars i.on').count()).toBe(total)
  expect(errors).toEqual([])

  // Away and back before the answer: the card on the table is the one that is mailed.
  await openWithCity(page, first!.handle)
  await startSending()
  await button(page, 'Next').click()
  await button(page, 'Back').click()
  await expect(credit(page)).toBeVisible()
  waiting.at(-1)!()
  await expect(page.getByRole('heading', { name: 'On its way!' })).toBeVisible()
  await expect(mailbox).toHaveCount(0)

  // Away and back while the mailbox is still there: the card is dealt once and keeps the focus.
  await openWithCity(page, first!.handle)
  await startSending()
  waiting.at(-1)!()
  await expect(mailbox).toHaveCount(1)
  const gone = page.waitForTimeout(1600)
  await button(page, 'Next').click()
  await button(page, 'Back').click()
  const dealt = await page.locator('#table .card:not(.gone)').elementHandle()
  await gone
  expect(await dealt!.evaluate(card => card.isConnected && !card.classList.contains('gone'))).toBe(true)
  await expect(button(page, 'Back')).toBeFocused()

  // A refusal that comes late says what it is about.
  await page.route('**/api/postcards/credit', route => new Promise<void>(answer => { waiting.push(answer) })
    .then(() => route.fulfill({ status: 404, json: { error: 'No resident called nobody. Check the name and try again.' } })))
  await openWithCity(page, first!.handle)
  await startSending()
  await button(page, 'Next').click()
  waiting.at(-1)!()
  await expect(news).toHaveText('About the free credit: No resident called nobody. Check the name and try again.')
  expect(errors).toEqual([])
})

test('a tap on the credit card\'s empty paper only puts the keyboard away; a swipe still goes on', async ({ page }) => {
  const [first] = await everyName(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await openWithCity(page, first!.handle)
  await goToCredit(page)
  await page.locator('#gift').click()
  const { x, y, width, height } = (await page.locator('#table .card').boundingBox())!
  for (const side of [.1, .4]) {
    await page.mouse.click(x + width * side, y + height * .1)
    await expect(credit(page)).toBeVisible()
    await expect(page.locator('#gift')).not.toBeFocused()
  }
  await page.mouse.move(x + width * .6, y + height * .1)
  await page.mouse.down()
  await page.mouse.move(x + width * .2, y + height * .1)
  await page.mouse.up()
  await expect(page.getByRole('heading', { name: `That was ${first!.handle}'s 2026` })).toBeVisible()
})

test('without the city\'s list, or after closing day, the credit card is left out and the end card stays', async ({ page }) => {
  const [first] = await everyName(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const headings = async (open = async () => {
    await page.goto(`/postcards/${first!.handle}`)
    await expect(heading(page)).toBeVisible()
  }) => {
    await open()
    const seen: (string | null)[] = []
    for (let i = await page.locator('#bars i').count(); i > 0; i -= 1) {
      seen.push(await heading(page).textContent())
      await page.keyboard.press('ArrowRight')
    }
    return seen
  }
  const open = await headings(() => openWithCity(page, first!.handle))
  expect(open.slice(-3)).toEqual(['Hi from', 'One left. Who gets it?', `That was ${first!.handle}'s 2026`])
  const closed = open.filter(text => text !== 'One left. Who gets it?')

  await serverDay(page, '2027-01-02')
  expect(await headings()).toEqual(closed)
  await serverDay(page, '2026-12-23')
  await page.route(CITY_LIST, route => route.abort())
  expect(await headings()).toEqual(closed)
})

test('a shared link shows the cover, then the postcard, and never waits for the city\'s list', async ({ page }) => {
  const [first] = await everyName(page)
  const bars = page.locator('#bars i')
  const theEnd = page.getByRole('heading', { name: `That was ${first!.handle}'s 2026` })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const isAtTheEnd of [false, true]) {
    const sendNumbers = await hold(page, new RegExp(`${NAMES_PATH}/${first!.handle}$`, 'u'))
    const sendCity = await hold(page, CITY_LIST)
    await page.goto(`/postcards/${first!.handle}`)
    await expect(page.locator('#hero .bg')).toBeVisible()
    for (const part of ['#close', '#form', '.how', '#show']) await expect(page.locator(part)).toBeHidden()

    sendNumbers()
    await expect(heading(page)).toHaveText('Greetings from')
    await expect(page.locator('#hero')).toBeHidden()
    const cards = await bars.count()
    if (isAtTheEnd) for (let i = 1; i < cards; i += 1) await page.keyboard.press('ArrowRight')
    const city = page.waitForResponse(CITY_LIST)
    sendCity()
    await (await city).finished()
    if (isAtTheEnd) {
      // Too late: the last card stays the last card.
      await page.evaluate(() => new Promise(requestAnimationFrame))
      await expect(theEnd).toBeVisible()
      await expect(button(page, 'Another')).toBeVisible()
      await expect(bars).toHaveCount(cards)
      return
    }
    await expect(bars).toHaveCount(cards + 1)
    await goToCredit(page)
    await page.keyboard.press('ArrowRight')
    await expect(theEnd).toBeVisible()
    await expect(page.locator('#bars i.on')).toHaveCount(cards + 1)
  }
})

test('a shared link that does not load keeps its name, so Open and a reload both try it again', async ({ page }) => {
  const [first] = await everyName(page)
  const path = `/postcards/${first!.handle}`
  let isDown = true
  await page.route(`**${NAMES_PATH}/${first!.handle}`, route => isDown ? route.fulfill({ status: 500, body: 'no answer' }) : route.continue())
  for (const again of [() => button(page, 'Open').click(), () => page.reload()]) {
    isDown = true
    await page.goto(path)
    await expect(page.locator('#miss')).toHaveText("That didn't load. Try again.")
    await expect(page.getByRole('combobox', { name: "Who's your resident?" })).toHaveValue(first!.handle)
    expect(new URL(page.url()).pathname).toBe(path)
    isDown = false
    await again()
    await expect(heading(page)).toHaveText('Greetings from')
  }
})

test('How it works never slides the postcard over Close on a small phone', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 568 })
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await page.goto('/postcards')
  await page.locator('.how summary').click()
  await expect(page.getByRole('link', { name: 'Leave my resident out' })).toBeVisible()
  await page.getByRole('link', { name: 'Close', exact: true }).click({ trial: true, timeout: 5_000 })
})

test('reduced motion shows finished cards, and no width scrolls sideways', async ({ page }) => {
  const [first] = await everyName(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  for (const width of [320, 390, 768, 1440]) {
    await page.setViewportSize({ width, height: 800 })
    for (const path of ['/postcards', `/postcards/${first!.handle}`]) {
      await page.goto(path)
      await expect(path === '/postcards' ? page.locator('#hero') : heading(page)).toBeVisible()
      expect(await page.evaluate(() => document.getAnimations().filter(motion => motion.playState === 'running').length), path).toBe(0)
      expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth), `${path} at ${width}`).toBeLessThanOrEqual(0)
    }
  }
})

test('a name with no postcard says so, until the next letter is typed', async ({ page }) => {
  await page.goto('/postcards/zz-nobody')
  const miss = page.locator('#miss')
  await expect(miss).toHaveText('No postcard for zz-nobody this year. Try another name.')
  await page.getByRole('combobox', { name: "Who's your resident?" }).pressSequentially('a')
  await expect(miss).toBeEmpty()
})

test('from the Android app the address and the way back stay in the app', async ({ page }) => {
  const [first] = await everyName(page)
  await page.goto('/postcards?from=app')
  await expect(page.getByRole('link', { name: 'Close', exact: true })).toHaveAttribute('href', '/window?from=app')
  await page.getByRole('combobox', { name: "Who's your resident?" }).fill(first!.handle)
  await page.keyboard.press('Escape')
  await button(page, 'Open').click()
  await expect(page).toHaveURL(new RegExp(`/postcards/${first!.handle}\\?from=app$`, 'u'))
  await button(page, 'Names').click()
  await expect(page).toHaveURL(/\/postcards\?from=app$/u)
})
