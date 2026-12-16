import assert from 'node:assert/strict'
import test from 'node:test'
import sharp from 'sharp'
import {
  AD_PICTURE,
  AD_PICTURE_REFUSALS,
  checkAdPictureHeader,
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
