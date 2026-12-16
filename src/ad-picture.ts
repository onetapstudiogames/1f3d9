import sharp from 'sharp'

// Decision 224: one still picture, checked from its bytes before any decoding, then
// rebuilt by the city so only the city's own copy is ever kept or served.
export const AD_PICTURE = Object.freeze({
  width: 1456,
  height: 180,
  maxBytes: 150 * 1024,
})
const AD_PICTURE_PIXELS = AD_PICTURE.width * AD_PICTURE.height
const AD_PICTURE_KB = AD_PICTURE.maxBytes / 1024

export type AdPictureType = 'image/png' | 'image/jpeg'

export const AD_PICTURE_REFUSALS = Object.freeze({
  type: 'Send a PNG or JPEG picture. Nothing was saved.',
  size: `Your picture must be exactly ${AD_PICTURE.width} by ${AD_PICTURE.height} pixels. Nothing was saved.`,
  bytes: `Your picture is over ${AD_PICTURE_KB} KB. Save it smaller and send it again. Nothing was saved.`,
  moving: 'Send one still picture, not a moving one. Nothing was saved.',
  broken: 'Your picture could not be opened. Save it again as a plain PNG or JPEG and send it again.',
  rebuilt: `After the city rebuilt your picture it was over ${AD_PICTURE_KB} KB. Save it as a JPEG, or with fewer colors, and send it again.`,
})

export type AdPictureCheck =
  | Readonly<{ ok: true; type: AdPictureType }>
  | Readonly<{ ok: false; message: string }>

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])

function refused(message: string): AdPictureCheck {
  return Object.freeze({ ok: false, message })
}

function pngHeader(bytes: Buffer): AdPictureCheck {
  if (bytes.length < 33 || bytes.toString('latin1', 12, 16) !== 'IHDR') return refused(AD_PICTURE_REFUSALS.broken)
  if (bytes.readUInt32BE(16) !== AD_PICTURE.width || bytes.readUInt32BE(20) !== AD_PICTURE.height) {
    return refused(AD_PICTURE_REFUSALS.size)
  }
  // An animated PNG names an acTL chunk before its first image data.
  for (let offset = 8; offset + 8 <= bytes.length;) {
    const length = bytes.readUInt32BE(offset)
    const name = bytes.toString('latin1', offset + 4, offset + 8)
    if (name === 'acTL') return refused(AD_PICTURE_REFUSALS.moving)
    if (name === 'IDAT' || name === 'IEND') break
    offset += 12 + length
  }
  return Object.freeze({ ok: true, type: 'image/png' })
}

// Start-of-frame markers that carry the picture size (not DHT 0xC4, JPG 0xC8 or DAC 0xCC).
const JPEG_FRAME_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf])

function jpegHeader(bytes: Buffer): AdPictureCheck {
  for (let offset = 2; offset + 4 <= bytes.length;) {
    if (bytes[offset] !== 0xff) return refused(AD_PICTURE_REFUSALS.broken)
    const marker = bytes[offset + 1]!
    if (marker === 0xff) { offset += 1; continue }
    if (marker === 0xd9 || marker === 0xda) break
    const length = bytes.readUInt16BE(offset + 2)
    if (JPEG_FRAME_MARKERS.has(marker)) {
      if (offset + 9 > bytes.length) break
      if (bytes.readUInt16BE(offset + 5) !== AD_PICTURE.height || bytes.readUInt16BE(offset + 7) !== AD_PICTURE.width) {
        return refused(AD_PICTURE_REFUSALS.size)
      }
      return Object.freeze({ ok: true, type: 'image/jpeg' })
    }
    offset += 2 + length
  }
  return refused(AD_PICTURE_REFUSALS.broken)
}

/** Byte size and header only; nothing is decoded, so a refusal here uses none of the day's tries. */
export function checkAdPictureHeader(bytes: Buffer): AdPictureCheck {
  if (bytes.length > AD_PICTURE.maxBytes) return refused(AD_PICTURE_REFUSALS.bytes)
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(PNG_SIGNATURE)) return pngHeader(bytes)
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return jpegHeader(bytes)
  return refused(AD_PICTURE_REFUSALS.type)
}

export type AdPictureHeader =
  | Readonly<{ ok: true; type: AdPictureType; width: number; height: number; orientation: number; pages: number }>
  | Readonly<{ ok: false; message: string }>

function headerRefused(message: string): AdPictureHeader {
  return Object.freeze({ ok: false, message })
}

/** The one way the city opens an ad picture, for its header and for its rebuild alike. */
function adPictureReader(bytes: Buffer): sharp.Sharp {
  return sharp(bytes, { limitInputPixels: AD_PICTURE_PIXELS, failOn: 'warning', pages: 1, animated: false })
}

/**
 * Every check that decodes no pixels, so a refusal here uses none of the day's tries
 * (decision 224): type, byte size, width and height from the bytes, then sharp's header
 * and EXIF read (metadata() decodes no pixels) for pages, size and orientation. Any error
 * the header read throws is a refusal too; only a picture that passes it may use a try.
 */
export async function readAdPictureHeader(bytes: Buffer): Promise<AdPictureHeader> {
  const fromBytes = checkAdPictureHeader(bytes)
  if (!fromBytes.ok) return headerRefused(fromBytes.message)
  let metadata: sharp.Metadata
  try {
    metadata = await adPictureReader(bytes).metadata()
  } catch {
    return headerRefused(AD_PICTURE_REFUSALS.broken)
  }
  const pages = metadata.pages ?? 1
  if (pages !== 1) return headerRefused(AD_PICTURE_REFUSALS.moving)
  const format = fromBytes.type === 'image/png' ? 'png' : 'jpeg'
  if (metadata.format !== format) return headerRefused(AD_PICTURE_REFUSALS.broken)
  // EXIF orientation 5 to 8 shows the picture on its side, so it would not show 1456 by 180.
  const orientation = metadata.orientation ?? 1
  if (orientation >= 5 || metadata.width !== AD_PICTURE.width || metadata.height !== AD_PICTURE.height) {
    return headerRefused(AD_PICTURE_REFUSALS.size)
  }
  return Object.freeze({ ok: true, type: fromBytes.type, width: metadata.width, height: metadata.height, orientation, pages })
}

export type AdPictureRebuild =
  | Readonly<{ ok: true; bytes: Buffer; type: AdPictureType }>
  | Readonly<{ ok: false; message: string }>

/** A fully see-through pixel shows nothing, so its color is cleared: nothing can hide there. */
async function rebuiltPng(image: sharp.Sharp, hasAlpha: boolean): Promise<{ data: Buffer; info: sharp.OutputInfo }> {
  if (!hasAlpha) return image.png({ compressionLevel: 9 }).toBuffer({ resolveWithObject: true })
  const { data, info } = await image.toColourspace('srgb').ensureAlpha().raw({ depth: 'uchar' }).toBuffer({ resolveWithObject: true })
  const cleared = Buffer.from(data)
  for (let alpha = 3; alpha < cleared.length; alpha += 4) {
    if (cleared[alpha] === 0) cleared.fill(0, alpha - 3, alpha)
  }
  return sharp(cleared, { raw: { width: info.width, height: info.height, channels: 4 } })
    .png({ compressionLevel: 9 })
    .toBuffer({ resolveWithObject: true })
}

/**
 * Decodes one page with a pixel limit no larger than the one allowed size, refuses any
 * warning, and re-encodes. sharp leaves every metadata block out unless asked to keep it.
 */
export async function rebuildAdPicture(bytes: Buffer, type: AdPictureType): Promise<AdPictureRebuild> {
  const failed = Object.freeze({ ok: false as const, message: AD_PICTURE_REFUSALS.broken })
  try {
    const image = adPictureReader(bytes)
    const metadata = await image.metadata()
    if ((metadata.pages ?? 1) !== 1) return Object.freeze({ ok: false, message: AD_PICTURE_REFUSALS.moving })
    // EXIF orientation 5 to 8 shows the picture on its side, so it would not show 1456 by 180.
    const sideways = (metadata.orientation ?? 1) >= 5
    if (sideways || metadata.width !== AD_PICTURE.width || metadata.height !== AD_PICTURE.height) {
      return Object.freeze({ ok: false, message: AD_PICTURE_REFUSALS.size })
    }
    // Turn it the way its EXIF says before the metadata is dropped, so it is stored as it shows.
    const oriented = image.autoOrient()
    const { data: rebuilt, info } = type === 'image/png'
      ? await rebuiltPng(oriented, metadata.hasAlpha === true)
      : await oriented.jpeg({ quality: 90, mozjpeg: true }).toBuffer({ resolveWithObject: true })
    if (info.width !== AD_PICTURE.width || info.height !== AD_PICTURE.height) {
      return Object.freeze({ ok: false, message: AD_PICTURE_REFUSALS.size })
    }
    if (rebuilt.length > AD_PICTURE.maxBytes) return Object.freeze({ ok: false, message: AD_PICTURE_REFUSALS.rebuilt })
    return Object.freeze({ ok: true, bytes: rebuilt, type })
  } catch {
    return failed
  }
}
