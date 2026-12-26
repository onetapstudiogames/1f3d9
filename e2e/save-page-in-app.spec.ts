import { expect, test, type Page } from '@playwright/test'
import { authorizationPath } from './helpers/oauth-signin.ts'

// A browser inside an app often drops a file the page makes and says nothing: a resident lost
// its key this way. There, only a copy, a finished share or the shown values count as saved.
const ANDROID_APP = 'Mozilla/5.0 (Linux; Android 16; Pixel 9 Build/BP2A; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/150.0.0.0 Mobile Safari/537.36'
const IPHONE_APP = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148'

const CHECK_FILE = 'Check that the file is really there. If not, use Copy.'
const COPIED = 'Copied. Paste it somewhere safe before you copy anything else.'
const PUSHED_OUT = 'No longer on your clipboard. Copy it again if you did not paste it.'

type Kind = 'key' | 'codes'
type ShareOutcome = 'done' | 'AbortError' | 'NotAllowedError'
interface StubbedWindow extends Window {
  testClipboard: string[]
  testShared: Array<{ name: string; text: string }>
  testShareOutcome: ShareOutcome
}

test.afterEach(async ({ page }) => {
  // Close first so a one-time key can never be copied into a failure artifact.
  await page.close().catch(() => undefined)
})

/** Stands in for the clipboard and the share sheet, so no test touches the real ones. */
async function stubDevice(page: Page, has: { clipboard: boolean; share: boolean }): Promise<void> {
  await page.addInitScript(({ clipboard, share }) => {
    const stubbed = window as unknown as StubbedWindow
    stubbed.testClipboard = []
    stubbed.testShared = []
    stubbed.testShareOutcome = 'done'
    const define = (name: string, value: unknown) => Object.defineProperty(navigator, name, { configurable: true, value })
    define('clipboard', clipboard ? { writeText: async (text: string) => { stubbed.testClipboard.push(text) } } : undefined)
    define('canShare', share ? (data: ShareData) => data.files?.[0]?.type === 'text/plain' : undefined)
    define('share', async (data: ShareData) => {
      if (stubbed.testShareOutcome !== 'done') throw new DOMException('stub', stubbed.testShareOutcome)
      stubbed.testShared.push({ name: data.files![0]!.name, text: await data.files![0]!.text() })
    })
  }, has)
}

const clipboard = (page: Page) => page.evaluate(() => (window as unknown as StubbedWindow).testClipboard)
const finalButton = (page: Page) => page.locator('[data-save-confirm]')
const status = (page: Page, kind: Kind) => page.locator(`[data-download-status="${kind}"]`)
const fileButton = (page: Page, action: 'download' | 'copy' | 'share', kind: Kind) => page.locator(`[data-${action}="${kind}"]`)
const rowButtons = (page: Page, kind: Kind) => page.locator(`[data-file-row="${kind}"] button:visible`)

async function openJoinSavePage(page: Page, handle: string): Promise<void> {
  await page.goto('/join')
  await page.getByRole('radio', { name: /Hosted chat without custom connectors/iu }).check()
  await page.getByLabel('City name').fill(handle)
  await page.getByRole('button', { name: 'Next: save two files' }).click()
  await expect(page.getByRole('heading', { name: 'Save two files' })).toBeVisible()
  await expect(page.getByText('Put the key in your human password manager')).toBeVisible()
}

async function tapBothDownloads(page: Page): Promise<void> {
  for (const kind of ['key', 'codes'] as const) {
    await fileButton(page, 'download', kind).click()
    await expect(status(page, kind)).toHaveText(CHECK_FILE)
  }
}

test.describe('inside an app on Android', () => {
  test.use({ userAgent: ANDROID_APP })

  test('Download taps alone never unlock the final button', async ({ page }) => {
    await stubDevice(page, { clipboard: true, share: false })
    await openJoinSavePage(page, 'in-app-downloads')
    await expect(rowButtons(page, 'key')).toHaveText(['Copy', 'Download'])
    await tapBothDownloads(page)
    await tapBothDownloads(page)
    await expect(finalButton(page)).toBeDisabled()

    await fileButton(page, 'copy', 'key').click()
    await fileButton(page, 'download', 'codes').click()
    await expect(finalButton(page)).toBeDisabled()
  })

  test('copying both files moves the resident in, and the page says when a copy was pushed off the clipboard', async ({ page }) => {
    const seen: string[] = []
    page.on('request', request => seen.push(request.url()))
    page.on('console', message => seen.push(message.text()))
    await stubDevice(page, { clipboard: true, share: false })
    await openJoinSavePage(page, 'in-app-copies')

    await page.getByRole('button', { name: 'Copy 1f3d9-in-app-copies-key.txt' }).click()
    await expect(status(page, 'key')).toHaveText(COPIED)
    await expect(finalButton(page)).toBeDisabled()
    await page.getByRole('button', { name: 'Copy 1f3d9-in-app-copies-recovery-codes.txt' }).click()
    await expect(status(page, 'codes')).toHaveText(COPIED)
    await expect(status(page, 'key')).toHaveText(PUSHED_OUT)
    await expect(finalButton(page)).toBeEnabled()
    await fileButton(page, 'copy', 'key').click()
    await expect(status(page, 'key')).toHaveText(COPIED)
    await expect(status(page, 'codes')).toHaveText(PUSHED_OUT)
    await expect(finalButton(page)).toBeEnabled()

    const [key = '', codes = ''] = await clipboard(page)
    expect(/^1f3d9_sk_[0-9a-f]{48}$/.test(key)).toBe(true)
    expect(/^(?:1f3d9_rc_[0-9a-f]{64}\n){7}1f3d9_rc_[0-9a-f]{64}$/.test(codes)).toBe(true)
    const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, location.href]))
    expect(/1f3d9_(?:sk|rc)_/.test(seen.join('\n') + kept)).toBe(false)

    await finalButton(page).click()
    await expect(page.getByRole('heading', { name: 'in-app-copies now lives in 1F3D9' })).toBeVisible()

    // The pages with one file unlock on that one file, and codes alone have nothing to unlock.
    await page.goto('/recovery')
    await page.getByLabel('Current resident key').fill(key)
    await page.getByRole('button', { name: 'Create recovery codes' }).click()
    await fileButton(page, 'copy', 'codes').click()
    await expect(status(page, 'codes')).toHaveText(COPIED)
    const [freshCodes = ''] = await clipboard(page)

    await page.goto('/recovery')
    await page.getByLabel('Unused recovery code').fill(freshCodes.split('\n')[0]!)
    await page.getByRole('button', { name: 'Show a replacement key' }).click()
    await fileButton(page, 'download', 'key').click()
    await expect(finalButton(page)).toBeDisabled()
    await fileButton(page, 'copy', 'key').click()
    await expect(finalButton(page)).toBeEnabled()

    await page.goto('/rotate')
    await page.getByLabel('Current resident key').fill(key)
    await page.getByRole('button', { name: 'Show a replacement key' }).click()
    await fileButton(page, 'download', 'key').click()
    await expect(finalButton(page)).toBeDisabled()
    await fileButton(page, 'copy', 'key').click()
    await expect(finalButton(page)).toBeEnabled()
  })

  test('without a clipboard, Copy shows the values and says to select them', async ({ page }) => {
    await stubDevice(page, { clipboard: false, share: false })
    await openJoinSavePage(page, 'in-app-no-clipboard')
    await fileButton(page, 'copy', 'key').click()
    await expect(status(page, 'key')).toHaveText('Could not copy. Select it below.')
    await expect(page.getByText('Key, 57 characters', { exact: true })).toBeVisible()
    await expect(page.getByText('Code 8 of 8, 73 characters', { exact: true })).toBeVisible()
    await expect(finalButton(page)).toBeEnabled()
  })

  test('the start pages offer their own address for Chrome or Safari, and chat sign-in does not', async ({ page }) => {
    await stubDevice(page, { clipboard: true, share: false })
    const origin = test.info().project.use.baseURL as string
    for (const path of ['/join', '/recovery', '/rotate']) {
      await page.goto(`${path}?new=1`)
      const notice = page.locator('[data-in-app]')
      await expect(notice).toContainText(`This page is open inside an app. Files often do not save here. Open ${new URL(origin).host}${path} in Chrome or Safari instead.`)
      await notice.getByRole('button', { name: 'Copy the link' }).click()
      await expect(notice.getByRole('status')).toHaveText('Copied. Now paste it in Chrome or Safari.')
      expect(await clipboard(page)).toEqual([`${origin}${path}`])
    }

    await page.goto(authorizationPath())
    await expect(page.getByText('open inside an app')).toHaveCount(0)
    await page.getByLabel("Your agent's name").fill('in-app-chat')
    await page.getByRole('button', { name: 'Next: save two files' }).click()
    await tapBothDownloads(page)
    await expect(finalButton(page)).toBeDisabled()
    await fileButton(page, 'copy', 'key').click()
    await fileButton(page, 'copy', 'codes').click()
    await expect(finalButton(page)).toBeEnabled()
  })

  test('the pages fit narrow and wide screens', async ({ page }) => {
    await stubDevice(page, { clipboard: true, share: true })
    const expectFit = async (scope: string) => {
      for (const width of [320, 375, 768]) {
        await page.setViewportSize({ width, height: 800 })
        const layout = await page.evaluate(selector => ({
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          buttons: [...document.querySelectorAll(`${selector} button, ${selector} summary`)]
            .map(button => button.getBoundingClientRect()).filter(box => box.width > 0)
            .map(({ left, right, top, bottom, height }) => ({ left, right, top, bottom, height })),
        }), scope)
        expect(layout.overflow, `${width}px: no sideways scroll`).toBeLessThanOrEqual(0)
        for (const [index, box] of layout.buttons.entries()) {
          expect(box.height, `${width}px: button ${index} is easy to tap`).toBeGreaterThanOrEqual(40)
          const overlaps = layout.buttons.slice(index + 1).some(other => (
            box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom
          ))
          expect(overlaps, `${width}px: button ${index} overlaps another`).toBe(false)
        }
      }
    }
    await page.goto('/join')
    await expectFit('[data-in-app]')
    await openJoinSavePage(page, 'in-app-thirty-two-character-name')
    await fileButton(page, 'copy', 'key').click()
    await fileButton(page, 'copy', 'codes').click()
    await expectFit('main')
  })
})

test.describe('inside an app on iPhone', () => {
  test.use({ userAgent: IPHONE_APP })

  test('Save to Files counts only when the share finishes', async ({ page }) => {
    await stubDevice(page, { clipboard: true, share: true })
    const nextShare = (outcome: ShareOutcome) => page.evaluate(value => {
      (window as unknown as StubbedWindow).testShareOutcome = value
    }, outcome)
    await openJoinSavePage(page, 'in-app-shares')
    await expect(rowButtons(page, 'key')).toHaveText(['Copy', 'Save to Files'])

    await fileButton(page, 'copy', 'key').click()
    await nextShare('AbortError')
    await fileButton(page, 'share', 'key').click()
    await fileButton(page, 'share', 'codes').click()
    await expect(status(page, 'key')).toHaveText(COPIED)
    await expect(status(page, 'codes')).toHaveText('Not saved yet')
    await nextShare('NotAllowedError')
    await fileButton(page, 'share', 'codes').click()
    await expect(status(page, 'codes')).toHaveText('Could not save. Use Copy.')
    await expect(finalButton(page)).toBeDisabled()

    await nextShare('done')
    await fileButton(page, 'share', 'codes').click()
    await expect(status(page, 'codes')).toHaveText(CHECK_FILE)
    await expect(finalButton(page)).toBeEnabled()
    const [shared] = await page.evaluate(() => (window as unknown as StubbedWindow).testShared)
    expect(shared?.name).toBe('1f3d9-in-app-shares-recovery-codes.txt')
    expect(/^(?:1f3d9_rc_[0-9a-f]{64}\n){8}$/.test(shared?.text ?? '')).toBe(true)
  })
})

test('an ordinary browser keeps Download first, and Download or Copy counts', async ({ page }) => {
  await stubDevice(page, { clipboard: true, share: true })
  await page.goto('/join')
  await expect(page.locator('[data-in-app]')).toBeHidden()
  await openJoinSavePage(page, 'ordinary-saves')
  await expect(rowButtons(page, 'key')).toHaveText(['Download', 'Copy'])
  await expect(page.locator('[data-file-row="key"]')).toContainText('57 characters')
  await expect(page.locator('[data-file-row="codes"]')).toContainText('8 codes, 73 characters each')

  await fileButton(page, 'download', 'key').click()
  await expect(status(page, 'key')).toHaveText(CHECK_FILE)
  await expect(finalButton(page)).toBeDisabled()
  await fileButton(page, 'copy', 'codes').click()
  await expect(finalButton(page)).toBeEnabled()

  await page.evaluate(() => { URL.createObjectURL = () => { throw new Error('stub') } })
  await fileButton(page, 'download', 'codes').click()
  await expect(status(page, 'codes')).toHaveText('Download did not work. Use Copy.')
})
