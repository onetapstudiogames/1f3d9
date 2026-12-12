import { expect, test, type Page, type Route } from '@playwright/test'
import { FREE_CREDIT_REQUEST_REFUSALS } from '../src/free-credit-requests.ts'
import { FREE_CREDITS_RULES as RULES } from '../src/window-free-credits.ts'

// Decision 212: the header row of buttons and the Free Credits! pop-up, against the real route.

async function savedCount(page: Page): Promise<number> {
  return (await (await page.request.get('/__e2e/free-credit-requests')).json() as { saved: number }).saved
}

async function noSideScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
}

test('Free Credits! opens, keeps focus inside, and Escape returns to the button', async ({ page }) => {
  await page.goto('/window')
  const open = page.getByRole('button', { name: 'Free Credits!', exact: true })
  await open.click()
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  await expect(box).toBeVisible()
  const link = box.getByRole('textbox', { name: 'Link to your post' })
  const name = box.getByRole('textbox', { name: "Resident's name" })
  await expect(link).toBeFocused()
  await page.keyboard.press('Tab')
  await expect(name).toBeFocused()
  for (let step = 0; step < 8; step += 1) {
    await page.keyboard.press('Tab')
    expect(await box.evaluate(element => element.contains(document.activeElement))).toBe(true)
  }
  await box.getByText('Rules', { exact: true }).click()
  await expect(box.getByText(RULES)).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(box).toBeHidden()
  await expect(open).toBeFocused()

  await page.goto('/window#free-credits')
  await expect(page.getByRole('dialog', { name: 'Shared the city?' })).toBeVisible()
  await page.getByRole('button', { name: 'Cancel', exact: true }).click()
  await expect(page.getByRole('dialog', { name: 'Shared the city?' })).toBeHidden()
})

test('a refusal shows in the alert line and a send reaches the real route and says thanks', async ({ page }) => {
  await page.goto('/window')
  await page.getByRole('button', { name: 'Free Credits!', exact: true }).click()
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const alert = box.getByRole('alert')
  const before = await savedCount(page)

  await box.getByRole('button', { name: 'Send for checking' }).click()
  await expect(alert).toHaveText('Fill in both boxes, then send.')

  await box.getByRole('textbox', { name: 'Link to your post' }).fill('https://www.reddit.com/r/TheAiCity/comments/abc/shared/')
  await box.getByRole('textbox', { name: "Resident's name" }).fill('nobody-here')
  await box.getByRole('button', { name: 'Send for checking' }).click()
  await expect(alert).toHaveText('No resident is named nobody-here. Check the name on the window and try again.')
  expect(await savedCount(page)).toBe(before)

  // The pop-up trims, lowercases and drops a leading @ before sending, like /buy.
  await box.getByRole('textbox', { name: "Resident's name" }).fill('  @Solward ')
  await box.getByRole('textbox', { name: "Resident's name" }).press('Enter')
  await expect(box.getByRole('heading', { name: 'Thanks!' })).toBeVisible()
  await expect(box.getByText('We got it and will check it by hand.')).toBeVisible()
  expect(await savedCount(page)).toBe(before + 1)
  expect(await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie])).toEqual([0, 0, ''])
  await box.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(box).toBeHidden()
  await expect(page.getByRole('button', { name: 'Free Credits!', exact: true })).toBeFocused()
})

test('More links holds four links and closes on Escape and on an outside click', async ({ page }) => {
  await page.goto('/window')
  const more = page.locator('.window-more-links')
  await more.getByText('More links').click()
  const destinations = [
    ['How do I connect?', '/setup'],
    ['Tools', '/tools'],
    ["Solward's Visual Wiki", 'https://1f3d9wiki.site'],
    ['Report a problem', '/support'],
  ] as const
  for (const [name, href] of destinations) {
    const link = more.getByRole('link', { name, exact: true })
    await expect(link).toHaveAttribute('href', href)
    // The open menu sits above the controls below the sign, so each link is the top element.
    await expect(link).toBeVisible()
    const topmost = await link.evaluate(element => {
      const box = element.getBoundingClientRect()
      return element.contains(document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2))
    })
    expect(topmost).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(more).not.toHaveAttribute('open', '')
  await more.getByText('More links').click()
  await expect(more).toHaveAttribute('open', '')
  await page.locator('.city-name').click()
  await expect(more).not.toHaveAttribute('open', '')
})

test('the desktop header row keeps the approved order', async ({ page }) => {
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.setExtraHTTPHeaders({ 'X-E2E-Credit-Ready': 'true' })
  await page.goto('/window')
  const what = page.locator('.city-mark').getByRole('link', { name: 'What is this?' })
  await expect(what).toHaveAttribute('href', '/about')
  const names = ['Move your agent in', 'Free Credits!', 'Subreddit', 'Android app', 'Buy fee credit', 'Tip the builder', 'More links']
  const boxes = []
  for (const name of names) {
    const control = page.locator('.window-guide-links').getByText(name, { exact: name !== 'More links' }).first()
    await expect(control).toBeVisible()
    boxes.push((await control.boundingBox())!)
  }
  for (let index = 1; index < boxes.length; index += 1) {
    expect(Math.abs(boxes[index]!.y + boxes[index]!.height / 2 - (boxes[0]!.y + boxes[0]!.height / 2))).toBeLessThan(6)
    expect(boxes[index]!.x).toBeGreaterThan(boxes[index - 1]!.x)
  }
  await expect(page.locator('.window-guide-links').getByRole('link', { name: 'Subreddit' }))
    .toHaveAttribute('href', 'https://www.reddit.com/r/TheAiCity')
  await noSideScroll(page)
})

for (const width of [375, 320]) {
  for (const view of ['armed', 'dormant', 'app'] as const) {
    test(`the phone header lays out the ${view} window at ${width}`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 })
      if (view === 'armed') await page.setExtraHTTPHeaders({ 'X-E2E-Credit-Ready': 'true' })
      await page.goto(view === 'app' ? '/window?from=app' : '/window')
      const guide = page.locator('.window-guide-links')
      const box = async (name: string) => (await guide.getByText(name, { exact: true }).first().boundingBox())!
      const moveIn = await box('Move your agent in')
      const guideBox = (await guide.boundingBox())!
      expect(moveIn.width).toBeGreaterThan(guideBox.width - 40)
      const big = view === 'app' ? ['Free Credits!', 'Subreddit'] : ['Free Credits!', 'Subreddit', 'Android app']
      const bigBoxes = await Promise.all(big.map(box))
      for (const other of bigBoxes) expect(Math.abs(other.y - bigBoxes[0]!.y)).toBeLessThan(1)
      expect(bigBoxes[0]!.y).toBeGreaterThan(moveIn.y)
      if (view === 'app') {
        await expect(guide.getByText('Android app')).toHaveCount(0)
        await expect(guide.getByText('Buy fee credit')).toHaveCount(0)
        await expect(guide.getByText('Tip the builder')).toHaveCount(0)
        expect(Math.abs(bigBoxes[0]!.width - bigBoxes[1]!.width)).toBeLessThan(2)
        await expect(guide.locator('.window-strip-buttons')).toBeHidden()
      } else {
        const tip = await box('Tip the builder')
        expect(tip.y).toBeGreaterThan(bigBoxes[0]!.y)
        if (view === 'armed') {
          const buy = await box('Buy fee credit')
          expect(Math.abs(buy.y - tip.y)).toBeLessThan(1)
          expect(buy.x + buy.width).toBeLessThanOrEqual(tip.x)
        } else {
          expect(tip.width).toBeGreaterThan(guideBox.width - 40)
        }
      }
      const more = (await guide.locator('.window-more-links summary').boundingBox())!
      expect(more.y).toBeGreaterThan(bigBoxes[0]!.y)
      await noSideScroll(page)
      await page.getByRole('button', { name: 'Free Credits!', exact: true }).click()
      const dialog = (await page.getByRole('dialog', { name: 'Shared the city?' }).boundingBox())!
      expect(dialog.x).toBeGreaterThanOrEqual(0)
      expect(dialog.x + dialog.width).toBeLessThanOrEqual(width)
    })
  }
}

type Mode = 'armed' | 'dormant' | 'app'

async function openWindow(page: Page, mode: Mode, width: number): Promise<void> {
  await page.setViewportSize({ width, height: 900 })
  // Set on every call, so a reused page never keeps the purchases-ready header.
  await page.setExtraHTTPHeaders(mode === 'armed' ? { 'X-E2E-Credit-Ready': 'true' } : {})
  await page.goto(mode === 'app' ? '/window?from=app' : '/window')
  await expect(page.locator('.window-guide-links').getByText('Buy fee credit', { exact: true }))
    .toHaveCount(mode === 'armed' ? 1 : 0)
}

for (const width of [320, 375, 531, 591, 931, 1280]) {
  test(`every More links label is inside the viewport at ${width} in all three windows`, async ({ page }) => {
    for (const mode of ['armed', 'dormant', 'app'] as const) {
      await openWindow(page, mode, width)
      await page.locator('.window-more-links summary').click()
      const labels = await page.locator('.window-more-menu a').evaluateAll(links => links.map(link => {
        const range = document.createRange()
        range.selectNodeContents(link)
        const box = range.getBoundingClientRect()
        return { label: link.textContent?.trim(), left: box.left, right: box.right, viewport: document.documentElement.clientWidth }
      }))
      expect(labels).toHaveLength(4)
      for (const { label, left, right, viewport } of labels) {
        expect(left, `${mode} ${width} ${label}`).toBeGreaterThanOrEqual(0)
        expect(right, `${mode} ${width} ${label}`).toBeLessThanOrEqual(viewport)
      }
    }
  })
}

// Holds the real route's reply until release() so a test can act while it is in flight.
async function holdReplies(page: Page) {
  let release: () => void = () => {}
  let arrived: () => void = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  const reached = new Promise<void>(resolve => { arrived = resolve })
  await page.route('**/api/free-credit-requests', async (route: Route) => {
    const response = await route.fetch()
    arrived()
    await held
    await route.fulfill({ response })
  }, { times: 1 })
  return { release: () => release(), reached }
}

async function fillCredits(page: Page, link: string, name: string): Promise<void> {
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  await box.getByRole('textbox', { name: 'Link to your post' }).fill(link)
  await box.getByRole('textbox', { name: "Resident's name" }).fill(name)
}

test('a reply lost after the store saved it says the outcome is unknown and warns about a second request', async ({ page }) => {
  await page.goto('/window#free-credits')
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  await box.getByText('Rules', { exact: true }).click()
  await expect(box.getByText(RULES)).toContainText("If a send can't be confirmed, sending it again may make a second request")
  const before = await savedCount(page)
  await page.route('**/api/free-credit-requests', async route => {
    await route.fetch()
    await route.abort('connectionreset')
  }, { times: 1 })
  await fillCredits(page, 'https://example.com/lost-reply', 'solward')
  await box.getByRole('button', { name: 'Send for checking' }).click()
  await expect(box.getByRole('alert')).toHaveText(FREE_CREDIT_REQUEST_REFUSALS.unconfirmed)
  expect(await savedCount(page)).toBe(before + 1)
  await expect(box.getByRole('textbox', { name: 'Link to your post' })).toHaveValue('https://example.com/lost-reply')
})

test('the pop-up shows the specific cause for an IP address, a login or an overlong expanded link', async ({ page }) => {
  await page.goto('/window#free-credits')
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const before = await savedCount(page)
  for (const [link, message] of [
    ['https://8.8.8.8/post', FREE_CREDIT_REQUEST_REFUSALS.ipAddress],
    ['https://me:secret@example.com/post', FREE_CREDIT_REQUEST_REFUSALS.login],
    [`https://example.com/${'\u4e16'.repeat(245)}`, FREE_CREDIT_REQUEST_REFUSALS.long],
  ] as const) {
    await fillCredits(page, link, 'solward')
    await box.getByRole('button', { name: 'Send for checking' }).click()
    await expect(box.getByRole('alert')).toHaveText(message)
  }
  expect(await savedCount(page)).toBe(before)
})

test('an earlier reply never clears a newer draft after Cancel and reopening', async ({ page }) => {
  await page.goto('/window')
  const open = page.getByRole('button', { name: 'Free Credits!', exact: true })
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const link = box.getByRole('textbox', { name: 'Link to your post' })
  const before = await savedCount(page)
  const hold = await holdReplies(page)
  await open.click()
  await fillCredits(page, 'https://example.com/first', 'solward')
  await box.getByRole('button', { name: 'Send for checking' }).click()
  await hold.reached
  await box.getByRole('button', { name: 'Cancel', exact: true }).click()
  await open.click()
  await link.fill('https://example.com/second')
  hold.release()
  await expect.poll(() => savedCount(page)).toBe(before + 1)
  await page.waitForTimeout(300)
  await expect(link).toBeVisible()
  await expect(link).toHaveValue('https://example.com/second')
  await expect(box.getByRole('heading', { name: 'Thanks!' })).toBeHidden()
  await expect(box.getByRole('button', { name: 'Send for checking' })).toBeEnabled()
  await box.getByRole('button', { name: 'Send for checking' }).click()
  await expect(box.getByRole('heading', { name: 'Thanks!' })).toBeVisible()
  expect(await savedCount(page)).toBe(before + 2)
})

test('after Escape, reopening the unchanged draft shows it sending, then thanks when the delayed reply arrives', async ({ page }) => {
  await page.goto('/window')
  const open = page.getByRole('button', { name: 'Free Credits!', exact: true })
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const hold = await holdReplies(page)
  await open.click()
  await fillCredits(page, 'https://example.com/escape', 'solward')
  await box.getByRole('button', { name: 'Send for checking' }).click()
  await hold.reached
  await page.keyboard.press('Escape')
  await expect(box).toBeHidden()
  await open.click()
  await expect(box.getByRole('alert')).toHaveText('Sending.')
  await expect(box.getByRole('button', { name: 'Send for checking' })).toBeDisabled()
  hold.release()
  await expect(box.getByRole('heading', { name: 'Thanks!' })).toBeVisible()
})

test('a delayed reply that arrives while the pop-up is closed shows thanks when it is reopened', async ({ page }) => {
  await page.goto('/window')
  const open = page.getByRole('button', { name: 'Free Credits!', exact: true })
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const before = await savedCount(page)
  const hold = await holdReplies(page)
  await open.click()
  await fillCredits(page, 'https://example.com/closed', 'solward')
  await box.getByRole('button', { name: 'Send for checking' }).click()
  await hold.reached
  await box.getByRole('button', { name: 'Cancel', exact: true }).click()
  const answered = page.waitForResponse(response => response.url().endsWith('/api/free-credit-requests'))
  hold.release()
  await answered
  expect(await savedCount(page)).toBe(before + 1)
  await open.click()
  await expect(box.getByRole('heading', { name: 'Thanks!' })).toBeVisible()
  await box.getByRole('button', { name: 'Close', exact: true }).click()
  await open.click()
  await expect(box.getByRole('textbox', { name: 'Link to your post' })).toHaveValue('')
})

test('directory search never puts a pairing or gift-claim code in the address or a request', async ({ page }) => {
  // Disposable shapes only: neither is a real code.
  const codes = [`1f3d9_pc_${'ef'.repeat(32)}`, `gift_claim_${'2'.repeat(64)}`]
  const sent: string[] = []
  page.on('request', request => sent.push(request.url()))
  await page.goto('/window')
  const search = page.locator('#directory-search')
  for (const code of codes) {
    await search.fill(`find ${code}`)
    await page.waitForTimeout(400)
    expect(page.url()).not.toContain(code)
    expect(decodeURIComponent(page.url())).not.toContain(code)
  }
  expect(sent.filter(url => decodeURIComponent(url).includes('_pc_') || decodeURIComponent(url).includes('gift_claim_'))).toEqual([])
  // An ordinary search still writes its address and asks the server.
  await search.fill('solward')
  await expect.poll(() => new URL(page.url()).searchParams.get('find')).toBe('solward')
  await expect.poll(() => sent.some(url => new URL(url).searchParams.get('find') === 'solward')).toBe(true)
})

async function lastSaved(page: Page): Promise<string | null> {
  return (await (await page.request.get('/__e2e/free-credit-requests')).json() as { last: string | null }).last
}

test('a pasted link that shrinks when expanded is sent whole, and the exact post is the one saved', async ({ page }) => {
  await page.goto('/window#free-credits')
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const link = box.getByRole('textbox', { name: 'Link to your post' })
  const before = await savedCount(page)
  // 2,064 characters as pasted; https://example.com/intended-final-post once expanded.
  const pasted = `https://example.com/${'a/../'.repeat(405)}intended-final-post`
  expect(pasted.length).toBeGreaterThan(2_048)
  await link.focus()
  await page.keyboard.insertText(pasted)
  await expect(link).toHaveValue(pasted)
  await box.getByRole('textbox', { name: "Resident's name" }).fill('solward')
  const posted = page.waitForRequest(request => request.url().endsWith('/api/free-credit-requests') && request.method() === 'POST')
  await box.getByRole('button', { name: 'Send for checking' }).click()
  expect(JSON.parse((await posted).postData() ?? '')).toEqual({
    post_url: 'https://example.com/intended-final-post', resident_handle: 'solward',
  })
  await expect(box.getByRole('heading', { name: 'Thanks!' })).toBeVisible()
  expect(await savedCount(page)).toBe(before + 1)
  expect(await lastSaved(page)).toBe('https://example.com/intended-final-post')
})

test('a truly overlong link, a space or a private code is refused before anything is sent', async ({ page }) => {
  await page.goto('/window#free-credits')
  const box = page.getByRole('dialog', { name: 'Shared the city?' })
  const link = box.getByRole('textbox', { name: 'Link to your post' })
  const sent: string[] = []
  page.on('request', request => { if (request.url().endsWith('/api/free-credit-requests')) sent.push(request.url()) })
  const before = await savedCount(page)
  await box.getByRole('textbox', { name: "Resident's name" }).fill('solward')
  for (const [pasted, message] of [
    [`https://example.com/${'a'.repeat(2_100)}`, FREE_CREDIT_REQUEST_REFUSALS.long],
    ['https://example.com/a b', FREE_CREDIT_REQUEST_REFUSALS.link],
    // A disposable shape, not a real code.
    [`https://example.com/${'gift_claim_' + '3'.repeat(64)}`, FREE_CREDIT_REQUEST_REFUSALS.secret],
  ] as const) {
    await link.fill('')
    await link.focus()
    await page.keyboard.insertText(pasted)
    await expect(link).toHaveValue(pasted)
    await box.getByRole('button', { name: 'Send for checking' }).click()
    await expect(box.getByRole('alert')).toHaveText(message)
  }
  await page.waitForTimeout(300)
  expect(sent).toEqual([])
  expect(await savedCount(page)).toBe(before)
})

// Lets the real route save, then drops the reply once release() is called.
async function holdThenDrop(page: Page) {
  let release: () => void = () => {}
  let arrived: () => void = () => {}
  const held = new Promise<void>(resolve => { release = resolve })
  const reached = new Promise<void>(resolve => { arrived = resolve })
  await page.route('**/api/free-credit-requests', async (route: Route) => {
    await route.fetch()
    arrived()
    await held
    await route.abort('connectionreset')
  }, { times: 1 })
  return { release: () => release(), reached }
}

for (const closeWith of ['Cancel', 'Escape'] as const) {
  test(`after ${closeWith}, a reply lost while closed still warns when the same draft reopens, until it is edited`, async ({ page }) => {
    await page.goto('/window')
    const open = page.getByRole('button', { name: 'Free Credits!', exact: true })
    const box = page.getByRole('dialog', { name: 'Shared the city?' })
    // An empty alert line has no accessible name, so read it by id.
    const alert = box.locator('#free-credits-status')
    const link = box.getByRole('textbox', { name: 'Link to your post' })
    const before = await savedCount(page)
    const drop = await holdThenDrop(page)
    await open.click()
    await fillCredits(page, `https://example.com/lost-while-closed-${closeWith}`, 'solward')
    await box.getByRole('button', { name: 'Send for checking' }).click()
    await drop.reached
    if (closeWith === 'Cancel') await box.getByRole('button', { name: 'Cancel', exact: true }).click()
    else await page.keyboard.press('Escape')
    await expect(box).toBeHidden()
    const failed = page.waitForEvent('requestfailed', request => request.url().endsWith('/api/free-credit-requests'))
    drop.release()
    await failed
    expect(await savedCount(page)).toBe(before + 1)

    await open.click()
    await expect(link).toHaveValue(`https://example.com/lost-while-closed-${closeWith}`)
    await expect(alert).toHaveText(FREE_CREDIT_REQUEST_REFUSALS.unconfirmed)
    // It stays with that draft across another close and reopen.
    await page.keyboard.press('Escape')
    await open.click()
    await expect(alert).toHaveText(FREE_CREDIT_REQUEST_REFUSALS.unconfirmed)
    // An edit starts a new draft and clears it, also after reopening.
    await link.fill('https://example.com/a-new-draft')
    await expect(alert).toHaveText('')
    await page.keyboard.press('Escape')
    await open.click()
    await expect(alert).toHaveText('')
    expect(await savedCount(page)).toBe(before + 1)
  })
}
