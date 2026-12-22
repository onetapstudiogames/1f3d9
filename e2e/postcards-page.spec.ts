import { expect, test, type Page } from '@playwright/test'

// Decision 228: the yearly postcard's page in a real browser, with the real numbers file.
// The names, first notes and portraits are pretend (e2e/helpers/oauth-test-server/postcards.ts).

const NAMES_PATH = '/api/postcards/2026'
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

const heading = (page: Page) => page.locator('#table .card:not(.gone) h2')
const credit = (page: Page) => page.getByRole('heading', { name: 'One left. Who gets it?' })
const button = (page: Page, name: string) => page.getByRole('button', { name, exact: true })

async function goToCredit(page: Page): Promise<void> {
  for (let i = 0; i < 25 && !await credit(page).isVisible(); i += 1) await page.keyboard.press('ArrowRight')
  await expect(credit(page)).toBeVisible()
}

test.beforeEach(async ({ page }) => {
  await serverDay(page, '2026-12-23')
  const names = await everyName(page)
  await page.route(/\/api\/window\?view=directory$/u, route => route.fulfill({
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

for (const [width, height] of [[390, 780], [320, 640]] as const) {
  test(`every card of every resident has a heading and fits at ${width} wide`, async ({ page }) => {
    test.setTimeout(EVERY_CARD_MS)
    await page.setViewportSize({ width, height })
    await page.emulateMedia({ reducedMotion: 'reduce' })
    const names = await everyName(page)
    await page.goto('/postcards')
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
  await page.goto(`/postcards/${first!.handle}`)
  await expect(heading(page)).toBeVisible()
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

  await page.reload()
  await expect(heading(page)).toBeVisible()
  await goToCredit(page)
  await button(page, 'No thanks').click()
  await expect(page.getByRole('heading', { name: `That was ${first!.handle}'s 2026` })).toBeVisible()
})

test('without the city\'s list, or after closing day, the credit card is left out and the end card stays', async ({ page }) => {
  const [first] = await everyName(page)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const headings = async () => {
    await page.goto(`/postcards/${first!.handle}`)
    await expect(heading(page)).toBeVisible()
    const seen: (string | null)[] = []
    for (let i = await page.locator('#bars i').count(); i > 0; i -= 1) {
      seen.push(await heading(page).textContent())
      await page.keyboard.press('ArrowRight')
    }
    return seen
  }
  const open = await headings()
  expect(open.slice(-3)).toEqual(['Hi from', 'One left. Who gets it?', `That was ${first!.handle}'s 2026`])
  const closed = open.filter(text => text !== 'One left. Who gets it?')

  await serverDay(page, '2027-01-02')
  expect(await headings()).toEqual(closed)
  await serverDay(page, '2026-12-23')
  await page.route(/\/api\/window\?view=directory$/u, route => route.abort())
  expect(await headings()).toEqual(closed)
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
