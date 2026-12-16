import assert from 'node:assert/strict'
import test from 'node:test'
import { ADVERTISE_JS } from '../src/advertise-page.ts'
import { AD_PICTURE } from '../src/ad-picture.ts'

type FakeElement = Record<string, unknown> & { listeners: Record<string, () => unknown> }

/** Runs the Advertise page script against a small fake page, with file reads finished by hand. */
function advertisePage() {
  const element = (): FakeElement => ({
    hidden: false, disabled: false, textContent: '', value: '', files: null,
    naturalWidth: 0, naturalHeight: 0, onload: null, onerror: null, src: '', listeners: {},
    addEventListener(this: FakeElement, type: string, listener: () => unknown) { this.listeners[type] = listener },
  })
  const elements: Record<string, FakeElement> = Object.fromEntries(
    ['send-error', 'send-status', 'send', 'pic', 'preview', 'link', 'alt', 'mail'].map(id => [id, element()]),
  )
  const document = { getElementById: (id: string) => elements[id], querySelector: () => ({ value: 'talk' }) }
  const readers: { file: unknown; result?: string; onload?: () => void }[] = []
  class FileReader {
    file: unknown
    result?: string
    onload?: () => void
    constructor() { readers.push(this) }
    readAsDataURL(file: unknown) { this.file = file }
  }
  const sent: Record<string, unknown>[] = []
  const fetch = async (_path: string, init: { body: string }) => {
    sent.push(JSON.parse(init.body) as Record<string, unknown>)
    return { status: 201, json: async () => ({ saved: true }) }
  }
  const URL = { createObjectURL: (file: { name: string }) => `blob:${file.name}`, revokeObjectURL: () => undefined }
  new Function('document', 'FileReader', 'fetch', 'URL', ADVERTISE_JS)(document, FileReader, fetch, URL)
  const { pic, preview, send } = elements as Record<string, FakeElement>
  const choose = (name: string) => {
    pic!.files = [{ name, type: 'image/png', size: 1_000 }]
    pic!.listeners.change!()
    preview!.naturalWidth = AD_PICTURE.width
    preview!.naturalHeight = AD_PICTURE.height
    ;(preview!.onload as () => void)()
    return readers.at(-1)!
  }
  const finish = (reader: (typeof readers)[number], data: string) => {
    reader.result = `data:image/png;base64,${data}`
    reader.onload!()
  }
  return { choose, finish, send: send!, sent }
}

test('an earlier picture that finishes reading late never replaces the one chosen after it', async () => {
  const page = advertisePage()
  const first = page.choose('first.png')
  const second = page.choose('second.png')
  assert.equal(page.send.disabled, true, 'Send waits while the chosen picture is still being read')
  page.finish(second, 'U0VDT05E')
  assert.equal(page.send.disabled, false)
  page.finish(first, 'RklSU1Q=')
  await (page.send.listeners.click as () => Promise<void>)()
  assert.equal(page.sent.length, 1)
  assert.equal(page.sent[0]!.picture, 'U0VDT05E', 'the picture sent is the one chosen last')
})
