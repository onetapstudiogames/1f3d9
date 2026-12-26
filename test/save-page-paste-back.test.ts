import assert from 'node:assert/strict'
import test from 'node:test'
import { credentialDownloads } from '../src/browser-identity-ui.ts'

// The browser behavior itself is proven in e2e/save-page-paste-back.spec.ts.

test('the lengths and the number of codes to paste back are counted from the values', () => {
  const html = credentialDownloads('counted', 'k'.repeat(12), ['a'.repeat(34), 'b'.repeat(34)])
  assert.match(html, /<span>12 characters<\/span>/u)
  assert.match(html, /<span>2 codes, 34 characters each<\/span>/u)
  assert.match(html, />Key, 12 characters<\/p><code>k{12}<\/code>/u)
  assert.match(html, />Code 2 of 2, 34 characters<\/p><code>b{34}<\/code>/u)
  assert.match(html, /role="status">Key: not pasted yet\. Codes: 0 of 2\.<\/p>/u)
})

test('the paste-back box can never be sent and asks the browser not to check, keep or correct what is in it', () => {
  const box = credentialDownloads('boxed', 'k'.repeat(12)).match(/<textarea[^>]*>/u)?.[0] ?? ''
  assert.doesNotMatch(box, /\sname=|\sform=/u)
  for (const attribute of ['spellcheck="false"', 'autocomplete="off"', 'autocorrect="off"', 'autocapitalize="none"']) {
    assert.ok(box.includes(attribute), attribute)
  }
  assert.doesNotMatch(credentialDownloads('codes-only', undefined, ['c'.repeat(12)]), /<textarea/u)
})
