import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import {
  AD_PICTURE,
  AD_PICTURE_REFUSALS,
  checkAdPictureHeader,
  readAdPictureHeader,
  rebuildAdPicture,
} from '../src/ad-picture.ts'

const { width, height } = AD_PICTURE

async function picture(format: 'png' | 'jpeg' | 'gif', size: Readonly<{ width: number; height: number }> = { width, height }, withMetadata = false): Promise<Buffer> {
  let image = sharp({ create: { ...size, channels: 3, background: { r: 40, g: 120, b: 90 } } })
  if (withMetadata) image = image.withExif({ IFD0: { Copyright: 'hidden-detail', ImageDescription: 'hidden-detail' } })
  return format === 'png' ? image.png().toBuffer() : format === 'jpeg' ? image.jpeg().toBuffer() : image.gif().toBuffer()
}

/** A two-frame animated PNG: an acTL chunk placed before the first image data. */
function animatedPng(still: Buffer): Buffer {
  const chunk = Buffer.alloc(20)
  chunk.writeUInt32BE(8, 0)
  chunk.write('acTL', 4, 'latin1')
  chunk.writeUInt32BE(2, 8)
  chunk.writeUInt32BE(0, 12)
  // The CRC is not checked before decoding; the header check refuses on the chunk name.
  return Buffer.concat([still.subarray(0, 33), chunk, still.subarray(33)])
}

/** A PNG header that declares a huge picture, followed by nothing worth decoding. */
function hugeDeclaredPng(): Buffer {
  const bytes = Buffer.alloc(64)
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(bytes, 0)
  bytes.writeUInt32BE(13, 8)
  bytes.write('IHDR', 12, 'latin1')
  bytes.writeUInt32BE(100_000, 16)
  bytes.writeUInt32BE(100_000, 20)
  return bytes
}

test('the picture table: only a still PNG or JPEG of the one size and byte limit passes the header check', async () => {
  const png = await picture('png')
  const jpeg = await picture('jpeg')
  assert.deepEqual(checkAdPictureHeader(png), { ok: true, type: 'image/png' })
  assert.deepEqual(checkAdPictureHeader(jpeg), { ok: true, type: 'image/jpeg' })
  const rows: readonly (readonly [string, Buffer, string])[] = [
    ['wrong size PNG', await picture('png', { width: 728, height: 90 }), AD_PICTURE_REFUSALS.size],
    ['wrong size JPEG', await picture('jpeg', { width: width, height: 181 }), AD_PICTURE_REFUSALS.size],
    ['GIF', await picture('gif'), AD_PICTURE_REFUSALS.type],
    ['animated PNG', animatedPng(png), AD_PICTURE_REFUSALS.moving],
    ['huge declared pixels', hugeDeclaredPng(), AD_PICTURE_REFUSALS.size],
    ['too many bytes', Buffer.concat([png, Buffer.alloc(AD_PICTURE.maxBytes)]), AD_PICTURE_REFUSALS.bytes],
    ['not a picture', Buffer.from('hello'), AD_PICTURE_REFUSALS.type],
  ]
  for (const [name, bytes, message] of rows) {
    assert.deepEqual(checkAdPictureHeader(bytes), { ok: false, message }, name)
  }
})

test('rebuilding keeps no metadata, makes new bytes, and refuses a picture that will not decode cleanly', async () => {
  const sent = await picture('jpeg', { width, height }, true)
  assert.ok(sent.includes(Buffer.from('hidden-detail')), 'the fixture carries metadata')
  const rebuilt = await rebuildAdPicture(sent, 'image/jpeg')
  assert.ok(rebuilt.ok)
  assert.ok(!rebuilt.bytes.equals(sent))
  assert.ok(!rebuilt.bytes.includes(Buffer.from('hidden-detail')))
  const metadata = await sharp(rebuilt.bytes).metadata()
  assert.deepEqual([metadata.format, metadata.width, metadata.height, metadata.exif], ['jpeg', width, height, undefined])

  const png = await rebuildAdPicture(await picture('png'), 'image/png')
  assert.ok(png.ok)
  assert.equal((await sharp(png.bytes).metadata()).format, 'png')

  // A truncated picture passes the header but fails decoding, which happens only after a try is used.
  const truncated = (await picture('png')).subarray(0, 60)
  assert.equal(checkAdPictureHeader(truncated).ok, true)
  assert.deepEqual(await rebuildAdPicture(truncated, 'image/png'), { ok: false, message: AD_PICTURE_REFUSALS.broken })
  assert.deepEqual(await rebuildAdPicture(hugeDeclaredPng(), 'image/png'), { ok: false, message: AD_PICTURE_REFUSALS.broken })
})

/** Left half red, right half blue, stored as a JPEG whose EXIF says how to turn it. */
async function orientedJpeg(orientation: number): Promise<Buffer> {
  const raw = Buffer.alloc(width * height * 3)
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const at = (y * width + x) * 3
      if (x < width / 2) raw[at] = 220
      else raw[at + 2] = 220
    }
  }
  return sharp(raw, { raw: { width, height, channels: 3 } }).withMetadata({ orientation }).jpeg().toBuffer()
}

async function leftPixel(bytes: Buffer): Promise<readonly number[]> {
  const { data } = await sharp(bytes).extract({ left: 10, top: 90, width: 1, height: 1 }).raw().toBuffer({ resolveWithObject: true })
  return [...data.subarray(0, 3)]
}

test('a JPEG turned by its EXIF is stored the way it shows, and one that shows on its side is refused', async () => {
  const upsideDown = await orientedJpeg(3)
  assert.equal(checkAdPictureHeader(upsideDown).ok, true)
  const rebuilt = await rebuildAdPicture(upsideDown, 'image/jpeg')
  assert.ok(rebuilt.ok)
  const metadata = await sharp(rebuilt.bytes).metadata()
  assert.deepEqual([metadata.width, metadata.height, metadata.orientation ?? 1], [width, height, 1])
  const [red, , blue] = await leftPixel(rebuilt.bytes)
  assert.ok(blue! > 150 && red! < 80, 'the picture was turned as its EXIF said, so the blue half is now on the left')

  assert.equal(checkAdPictureHeader(await orientedJpeg(6)).ok, true, 'stored 1456 by 180 but shown 180 by 1456')
  assert.deepEqual(await rebuildAdPicture(await orientedJpeg(6), 'image/jpeg'), { ok: false, message: AD_PICTURE_REFUSALS.size })
})

test('a PNG keeps no color hidden under fully see-through pixels once rebuilt', async () => {
  const marker = Buffer.from('hidden-marker-in-clear-pixels')
  const raw = Buffer.alloc(width * height * 4)
  for (let at = 0; at < width * height; at += 1) {
    raw[at * 4 + 1] = 120
    raw[at * 4 + 3] = at < marker.length ? 0 : 255
    if (at < marker.length) raw[at * 4] = marker[at]!
  }
  const sent = await sharp(raw, { raw: { width, height, channels: 4 } }).png().toBuffer()
  const rebuilt = await rebuildAdPicture(sent, 'image/png')
  assert.ok(rebuilt.ok)
  const { data, info } = await sharp(rebuilt.bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  assert.equal(info.channels, 4)
  for (let at = 0; at < marker.length; at += 1) {
    assert.equal(data[at * 4 + 3], 0, 'the clear pixels stay clear')
    assert.deepEqual([...data.subarray(at * 4, at * 4 + 3)], [0, 0, 0], 'a clear pixel keeps no color')
  }
  assert.deepEqual([...data.subarray(marker.length * 4, marker.length * 4 + 4)], [0, 120, 0, 255], 'seen pixels are unchanged')
})

test('the header read refuses a header sharp cannot read and every pre-decode failure, and passes a good picture', async () => {
  const png = await picture('png')
  const good = await readAdPictureHeader(png)
  assert.deepEqual(good, { ok: true, type: 'image/png', width, height, orientation: 1, pages: 1 })
  const badChecksum = Buffer.from(png)
  badChecksum[29]! ^= 1
  assert.equal(checkAdPictureHeader(badChecksum).ok, true, 'the bytes alone look right')
  assert.deepEqual(await readAdPictureHeader(badChecksum), { ok: false, message: AD_PICTURE_REFUSALS.broken })
  assert.deepEqual(await readAdPictureHeader(await orientedJpeg(6)), { ok: false, message: AD_PICTURE_REFUSALS.size })
  assert.equal((await readAdPictureHeader(await orientedJpeg(3))).ok, true, 'upside down still shows 1456 by 180')
  assert.deepEqual(await readAdPictureHeader(await picture('gif')), { ok: false, message: AD_PICTURE_REFUSALS.type })
  assert.deepEqual(await readAdPictureHeader(await picture('png', { width: 100, height: 180 })), { ok: false, message: AD_PICTURE_REFUSALS.size })
  assert.deepEqual(await readAdPictureHeader(Buffer.alloc(AD_PICTURE.maxBytes + 1)), { ok: false, message: AD_PICTURE_REFUSALS.bytes })
  assert.deepEqual(await readAdPictureHeader(hugeDeclaredPng()), { ok: false, message: AD_PICTURE_REFUSALS.size })
})
