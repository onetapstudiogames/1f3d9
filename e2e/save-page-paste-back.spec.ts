import { expect, test, type Page, type Request } from '@playwright/test'
import { authorizationPath, pasteBackSaved } from './helpers/oauth-signin.ts'

// A resident lost its key because a page took a Download tap as proof that the file existed.
// Only the saved key and codes, pasted back and matching, unlock the last button.

const SAVE_THESE = 'Save these now. Downloads do not always work. If a file is not there, use Copy.'
const SAVE_THIS = 'Save this now. Downloads do not always work. If the file is not there, use Copy.'
const CHECK_FILE = 'Check that the file is really there. If not, use Copy.'
const COPIED = 'Copied. Paste it somewhere safe before you copy anything else.'
const PUSHED_OUT = 'No longer on your clipboard. Copy it again if you did not paste it.'
const NOTHING_YET = 'Key: not pasted yet. Codes: 0 of 8.'
const ALL_MATCH = 'Key: matches. Codes: all 8 match.'

type Kind = 'key' | 'codes'
interface StubbedWindow extends Window { testClipboard: string[] }

test.afterEach(async ({ page }) => {
  // Close first so a one-time key can never be copied into a failure artifact.
  await page.close().catch(() => undefined)
})

/** Stands in for the clipboard, so no test touches the real one. */
async function stubClipboard(page: Page, works = true): Promise<void> {
  await page.addInitScript(available => {
    const stubbed = window as unknown as StubbedWindow
    stubbed.testClipboard = []
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: available ? { writeText: async (text: string) => { stubbed.testClipboard.push(text) } } : undefined,
    })
  }, works)
}

const clipboard = (page: Page) => page.evaluate(() => (window as unknown as StubbedWindow).testClipboard)
const lastButton = (page: Page) => page.locator('[data-save-confirm]')
const pasteBox = (page: Page) => page.getByRole('textbox', { name: /^Paste your .* back here$/u })
const pasteState = (page: Page) => page.locator('[data-paste-state]')
const fileState = (page: Page, kind: Kind) => page.locator(`[data-download-status="${kind}"]`)
const fileButton = (page: Page, action: 'download' | 'copy', kind: Kind) => page.locator(`[data-${action}="${kind}"]`)
const redMessage = (page: Page) => page.locator('h1 + .save-notice')

async function openJoinSavePage(page: Page, handle: string, client = 'hosted_browser'): Promise<void> {
  await page.goto('/join')
  await page.locator(`input[name="client_class"][value="${client}"]`).check()
  await page.getByLabel('City name').fill(handle)
  await page.getByLabel('City name').press('Enter')
  await expect(page.getByRole('heading', { name: 'Save two files' })).toBeVisible()
}

async function valuesOnPage(page: Page): Promise<{ key: string; codes: string[] }> {
  const [key = '', ...codes] = await page.locator('[data-file-content] code').allTextContents()
  expect(/^1f3d9_sk_[0-9a-f]{48}$/.test(key)).toBe(true)
  expect(codes.every(code => /^1f3d9_rc_[0-9a-f]{64}$/.test(code))).toBe(true)
  return { key, codes }
}

/** The same value with its last character changed to another hex digit. */
const oneOff = (value: string) => value.slice(0, -1) + (value.endsWith('0') ? '1' : '0')

test('Download, Copy, the shown values and other text never unlock the last button', async ({ page }) => {
  await stubClipboard(page)
  await openJoinSavePage(page, 'paste-back-taps')
  await expect(redMessage(page)).toHaveText(SAVE_THESE)
  await expect(page.locator('[data-file-row="key"] button')).toHaveText(['Copy', 'Download'])

  await fileButton(page, 'copy', 'key').click()
  await expect(fileState(page, 'key')).toHaveText(COPIED)
  await fileButton(page, 'copy', 'codes').click()
  await expect(fileState(page, 'codes')).toHaveText(COPIED)
  await expect(fileState(page, 'key')).toHaveText(PUSHED_OUT)
  await fileButton(page, 'download', 'codes').click()
  await expect(fileState(page, 'codes')).toHaveText(CHECK_FILE)
  await fileButton(page, 'copy', 'key').click()
  await expect(fileState(page, 'codes')).toHaveText(CHECK_FILE)
  await fileButton(page, 'download', 'key').click()
  await page.evaluate(() => { URL.createObjectURL = () => { throw new Error('stub') } })
  await fileButton(page, 'download', 'codes').click()
  await expect(fileState(page, 'codes')).toHaveText('Download did not work. Use Copy.')
  await page.getByText("Download didn't work?", { exact: true }).click()
  await page.getByRole('button', { name: 'Show them on this page' }).click()
  await expect(page.getByText('Code 8 of 8, 73 characters', { exact: true })).toBeVisible()
  await expect(pasteState(page)).toHaveText(NOTHING_YET)
  await pasteBox(page).fill('1f3d9-paste-back-taps-key.txt I saved both files')
  await expect(pasteState(page)).toHaveText(NOTHING_YET)
  await expect(lastButton(page)).toBeDisabled()

  // A reload shows no key again, so it has no box and no button that a tap could unlock.
  await page.reload()
  await expect(page.getByRole('heading', { name: 'Continue creating paste-back-taps' })).toBeVisible()
  await expect(lastButton(page)).toHaveCount(0)
})

test('anything short of the exact key and all 8 codes stays locked and says what is missing', async ({ page }) => {
  await openJoinSavePage(page, 'paste-back-wrong')
  const { key, codes } = await valuesOnPage(page)
  const expectLocked = async (pasted: string, state: string) => {
    await pasteBox(page).fill(pasted)
    await expect(pasteState(page)).toHaveText(state)
    await expect(lastButton(page)).toBeDisabled()
  }
  const wrongKeys = {
    'one character changed': oneOff(key),
    'one character missing at the end': key.slice(0, -1),
    'the first half is missing': key.slice(28),
    'broken over two lines': `${key.slice(0, 30)}\n${key.slice(30)}`,
    'another resident': `1f3d9_sk_${'5'.repeat(48)}`,
    'saved in capitals, which the city refuses': key.toUpperCase(),
  }
  for (const [name, wrong] of Object.entries(wrongKeys)) {
    await test.step(name, () => expectLocked(wrong, 'Key: does not match. Codes: 0 of 8.'))
  }
  await expectLocked('', NOTHING_YET)
  await expectLocked(codes.map(oneOff).join('\n'), NOTHING_YET)
  await expectLocked(codes.join('\n').toUpperCase(), NOTHING_YET)
  await expectLocked([...codes.slice(0, 7), codes[0]].join('\n'), 'Key: not pasted yet. Codes: 7 of 8.')
  await expectLocked(key, 'Key: matches. Codes: 7 of 8.')
  // What matched stays matched, so a wrong key pasted later takes nothing away.
  await expectLocked(oneOff(key), 'Key: matches. Codes: 7 of 8.')
  await pasteBox(page).fill(codes[7]!)
  await expect(pasteState(page)).toHaveText(ALL_MATCH)
  await expect(lastButton(page)).toBeEnabled()
  await pasteBox(page).fill('')
  await expect(pasteState(page)).toHaveText(ALL_MATCH)
  await expect(lastButton(page)).toBeEnabled()
})

test('all four client choices unlock with what Copy gave or with a whole note', async ({ page }) => {
  await stubClipboard(page)
  const notes: Record<string, (key: string, codes: readonly string[]) => string> = {
    hosted_browser: (key, codes) => `My city resident\r\n\r\nKey: "${key}"\r\nCodes:\r\n${codes.map(code => `  * ${code},`).join('\r\n')}\r\n`,
    coding_persistent: (key, codes) => `${[...codes].reverse().join(' ')}\t<${key}>`,
    coding_ephemeral: (key, codes) => `CITY_KEY=${key}\n${codes.map((code, index) => `${index + 1}. \`${code}\``).join('\n')}`,
  }
  for (const [client, note] of Object.entries(notes)) {
    await page.context().clearCookies()
    await openJoinSavePage(page, `paste-note-${client.replace('_', '-')}`, client)
    const { key, codes } = await valuesOnPage(page)
    await pasteBox(page).fill(note(key, codes))
    await expect(pasteState(page)).toHaveText(ALL_MATCH)
    await expect(lastButton(page)).toBeEnabled()
  }

  await page.context().clearCookies()
  await openJoinSavePage(page, 'paste-copied', 'oauth_refused')
  await fileButton(page, 'copy', 'codes').click()
  await fileButton(page, 'copy', 'key').click()
  await expect(fileState(page, 'key')).toHaveText(COPIED)
  for (const copied of await clipboard(page)) await pasteBox(page).fill(copied)
  await expect(lastButton(page)).toBeEnabled()
})

test('a second paste lands wherever the cursor is, with nothing between, and still counts', async ({ page }) => {
  for (const [name, cursor] of [['paste-behind', 57], ['paste-inside', 30]] as const) {
    await page.context().clearCookies()
    await openJoinSavePage(page, name)
    const { key, codes } = await valuesOnPage(page)
    await pasteBox(page).focus()
    await page.keyboard.insertText(key)
    await pasteBox(page).evaluate((box: HTMLTextAreaElement, at) => box.setSelectionRange(at, at), cursor)
    await page.keyboard.insertText(codes.join('\n'))
    await expect(pasteState(page)).toHaveText(ALL_MATCH)
    await expect(lastButton(page)).toBeEnabled()
  }
})

test('what is pasted stays on the page: only the key goes, once, in the last form', async ({ page }) => {
  const requests: Request[] = []
  const logs: string[] = []
  page.on('request', request => requests.push(request))
  page.on('console', message => logs.push(message.text()))
  page.on('pageerror', error => logs.push(String(error)))
  await openJoinSavePage(page, 'paste-private')
  const { key, codes } = await valuesOnPage(page)
  requests.length = 0
  await expect(pasteBox(page)).toHaveAttribute('spellcheck', 'false')
  expect(await pasteBox(page).evaluate((box: HTMLTextAreaElement) => [box.name, box.form])).toEqual(['', null])

  await pasteBox(page).fill(`${oneOff(key)}\n${codes.join('\n')}`)
  await expect(pasteState(page)).toHaveText('Key: does not match. Codes: all 8 match.')
  await pasteBox(page).fill(key)
  expect(requests).toHaveLength(0)
  const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, history.state, location.href]))
  expect(/_(?:sk|rc)_/.test(kept + logs.join('\n'))).toBe(false)

  // Shown again from history, the box is empty and what matched still counts.
  await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow', { persisted: true })))
  await expect(pasteBox(page)).toHaveValue('')
  await expect(lastButton(page)).toBeEnabled()

  // Hold the page still after the press to see the box emptied, then let the filled form go.
  await pasteBox(page).fill(key)
  await page.evaluate(() => document.addEventListener('submit', event => event.preventDefault()))
  await lastButton(page).click()
  await expect(pasteBox(page)).toHaveValue('')
  // Typing while the city answers does not make a sent form look ready to press again.
  await pasteBox(page).fill(key)
  await expect(lastButton(page)).toBeDisabled()
  await page.evaluate(() => document.querySelector<HTMLButtonElement>('[data-save-confirm]')!.form!.submit())
  await expect(page.getByRole('heading', { name: 'paste-private now lives in 1F3D9' })).toBeVisible()
  const sent = requests.filter(request => request.method() === 'POST')
  expect(sent).toHaveLength(1)
  const form = new URLSearchParams(sent[0]!.postData() ?? '')
  expect([...form.keys()].sort()).toEqual(['action', 'csrf', 'resident_key'])
  expect(form.get('resident_key') === key).toBe(true)
  expect(/_(?:sk|rc)_/.test(requests.map(request => request.url()).join('\n') + logs.join('\n'))).toBe(false)
})

test('chat sign-in, recovery and rotation ask for the same paste, and fresh codes have nothing to unlock', async ({ page }) => {
  await stubClipboard(page)
  await page.goto(authorizationPath())
  await page.getByLabel("Your agent's name").fill('paste-chat')
  await page.getByRole('button', { name: 'Next: save two files' }).click()
  await expect(redMessage(page)).toHaveText(SAVE_THESE)
  await fileButton(page, 'copy', 'key').click()
  await fileButton(page, 'copy', 'codes').click()
  await expect(lastButton(page)).toBeDisabled()
  await pasteBackSaved(page)

  await openJoinSavePage(page, 'paste-keys-only')
  const { key } = await valuesOnPage(page)
  await pasteBackSaved(page)
  await lastButton(page).click()
  await expect(page.getByRole('heading', { name: 'paste-keys-only now lives in 1F3D9' })).toBeVisible()

  await page.goto('/recovery')
  await page.getByLabel('Current resident key').fill(key)
  await page.getByRole('button', { name: 'Create recovery codes' }).click()
  await expect(redMessage(page)).toHaveText(SAVE_THIS)
  await expect(page.locator('[data-file-row="codes"] button')).toHaveText(['Copy', 'Download'])
  await expect(page.locator('textarea')).toHaveCount(0)
  await fileButton(page, 'copy', 'codes').click()
  await expect(fileState(page, 'codes')).toHaveText(COPIED)
  const [freshCodes = ''] = await clipboard(page)

  const expectKeyOnlyPage = async () => {
    await page.getByRole('button', { name: 'Show a replacement key' }).click()
    await expect(redMessage(page)).toHaveText(SAVE_THIS)
    await fileButton(page, 'download', 'key').click()
    await fileButton(page, 'copy', 'key').click()
    await expect(pasteState(page)).toHaveText('Key: not pasted yet.')
    await pasteBox(page).fill(key)
    await expect(pasteState(page)).toHaveText('Key: does not match.')
    await expect(lastButton(page)).toBeDisabled()
    await pasteBackSaved(page)
    await expect(pasteState(page)).toHaveText('Key: matches.')
  }
  await page.goto('/recovery')
  await page.getByLabel('Unused recovery code').fill(freshCodes.split('\n')[0]!)
  await expectKeyOnlyPage()
  await page.goto('/rotate')
  await page.getByLabel('Current resident key').fill(key)
  await expectKeyOnlyPage()
})

test('with no clipboard, Copy shows the values, and the keyboard alone can finish', async ({ page }) => {
  await stubClipboard(page, false)
  await openJoinSavePage(page, 'paste-keyboard')
  await fileButton(page, 'copy', 'key').focus()
  await page.keyboard.press('Enter')
  await expect(fileState(page, 'key')).toHaveText('Could not copy. Select it below.')
  await expect(page.getByText('Key, 57 characters', { exact: true })).toBeVisible()
  await expect(lastButton(page)).toBeDisabled()

  const { key, codes } = await valuesOnPage(page)
  await page.getByRole('button', { name: 'Show them on this page' }).focus()
  await page.keyboard.press('Tab')
  await expect(pasteBox(page)).toBeFocused()
  await page.keyboard.insertText([key, ...codes].join('\n'))
  await page.keyboard.press('Tab')
  await expect(lastButton(page)).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page.getByRole('heading', { name: 'paste-keyboard now lives in 1F3D9' })).toBeVisible()
})

async function expectFits(page: Page, where: string): Promise<void> {
  for (const width of [320, 375, 768]) {
    await page.setViewportSize({ width, height: 800 })
    const layout = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      targets: [...document.querySelectorAll('main button, main summary, main textarea')]
        .map(target => target.getBoundingClientRect()).filter(box => box.width > 0)
        .map(({ left, right, top, bottom, height }) => ({ left, right, top, bottom, height })),
    }))
    expect.soft(layout.overflow, `${where}, ${width}px: no sideways scroll`).toBeLessThanOrEqual(0)
    for (const [index, box] of layout.targets.entries()) {
      expect(box.height, `${where}, ${width}px: target ${index} is easy to tap`).toBeGreaterThanOrEqual(40)
      const overlaps = layout.targets.slice(index + 1).some(other => (
        box.left < other.right && other.left < box.right && box.top < other.bottom && other.top < box.bottom
      ))
      expect(overlaps, `${where}, ${width}px: target ${index} overlaps another`).toBe(false)
    }
  }
}

test('the save pages fit narrow and wide screens, even with the longest name in one piece', async ({ page }) => {
  await stubClipboard(page)
  await openJoinSavePage(page, 'w'.repeat(32))
  const { key } = await valuesOnPage(page)
  await fileButton(page, 'copy', 'key').click()
  await fileButton(page, 'copy', 'codes').click()
  await page.getByText("Download didn't work?", { exact: true }).click()
  await expectFits(page, 'join')
  await pasteBackSaved(page)
  await lastButton(page).click()
  await expect(page.getByRole('heading', { name: 'now lives in 1F3D9' })).toBeVisible()

  await page.goto('/rotate')
  await page.getByLabel('Current resident key').fill(key)
  await page.getByRole('button', { name: 'Show a replacement key' }).click()
  await expect(redMessage(page)).toHaveText(SAVE_THIS)
  await expectFits(page, 'rotate')
})

test.describe('without JavaScript', () => {
  test.use({ javaScriptEnabled: false })

  test('the red message shows and the last button stays off', async ({ page }) => {
    await openJoinSavePage(page, 'paste-no-script')
    await expect(redMessage(page)).toHaveText(SAVE_THESE)
    await expect(lastButton(page)).toBeDisabled()
  })
})
