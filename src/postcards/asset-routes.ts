import { readFileSync } from 'node:fs'
import type { Context, Hono } from 'hono'

// The postcard's own files: two fonts, the strip the cover's letters show
// through, and the picture in link previews. Mount these before any
// /postcards/:resident route.

export const POSTCARD_BLOCK_FONT_PATH = '/postcards/fonts/roboto-condensed-latin.woff2'
export const POSTCARD_HAND_FONT_PATH = '/postcards/fonts/caveat-brush-latin.woff2'
export const POSTCARD_LETTERS_PATH = '/postcards/letters.png'
export const POSTCARD_PREVIEW_PATH = '/postcards/preview.png'

function readAsset(url: URL): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(readFileSync(url))
}

const BLOCK_FONT = readAsset(new URL('../assets/postcards/roboto-condensed-latin.woff2', import.meta.url))
const HAND_FONT = readAsset(new URL('../assets/postcards/caveat-brush-latin.woff2', import.meta.url))
const LETTERS = readAsset(new URL('../assets/postcards/letters.png', import.meta.url))
const PREVIEW = readAsset(new URL('../assets/postcards/preview.png', import.meta.url))

function sendAsset(c: Context, body: Uint8Array<ArrayBuffer>, contentType: string): Response {
  c.header('Cache-Control', 'public, max-age=86400, s-maxage=604800, stale-while-revalidate=2592000')
  c.header('Cross-Origin-Resource-Policy', 'cross-origin')
  return c.body(body, 200, { 'Content-Type': contentType })
}

export function mountPostcardAssetRoutes(app: Hono): void {
  app.get(POSTCARD_BLOCK_FONT_PATH, c => sendAsset(c, BLOCK_FONT, 'font/woff2'))
  app.get(POSTCARD_HAND_FONT_PATH, c => sendAsset(c, HAND_FONT, 'font/woff2'))
  app.get(POSTCARD_LETTERS_PATH, c => sendAsset(c, LETTERS, 'image/png'))
  app.get(POSTCARD_PREVIEW_PATH, c => sendAsset(c, PREVIEW, 'image/png'))
}
