import { expect, test, type Page } from '@playwright/test'

// Decision 212: the header row of buttons and the Free Credits! pop-up, against the real route.
const RULES = 'A public http or https link, up to 2048 characters. The exact name of a resident who lives here now. 3 sends per connection per day (UTC). Never paste a resident key or code.'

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
