// The narrow entry keeps the image worker from bundling the whole shared package.
import { IMAGE_ATTACHMENT_MIME_TYPES } from '@ficus/shared/image-attachments'

/** The image formats the composer recognises, whether or not the server accepts them as they are. */
export type ImageFormat = 'png' | 'jpeg' | 'gif' | 'webp' | 'heic' | 'avif' | 'bmp' | 'tiff' | 'ico' | 'jxl' | 'unknown'

export type AcceptedImageMimeType = (typeof IMAGE_ATTACHMENT_MIME_TYPES)[number]

/** The formats the server stores as they are, with the MIME type it expects for each. */
export const ACCEPTED_FORMAT_MIME: Partial<Record<ImageFormat, AcceptedImageMimeType>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
}

/** Raster formats a browser may decode but the server does not accept: they are converted before upload. */
const CONVERTIBLE_MIME_TYPES = new Set([
  'image/heic',
  'image/heif',
  'image/heic-sequence',
  'image/heif-sequence',
  'image/avif',
  'image/bmp',
  'image/x-ms-bmp',
  'image/x-bmp',
  'image/tiff',
  'image/x-icon',
  'image/vnd.microsoft.icon',
  'image/jxl',
])

const EXTENSION_FORMATS: Record<string, ImageFormat> = {
  png: 'png',
  jpg: 'jpeg',
  jpeg: 'jpeg',
  jfif: 'jpeg',
  gif: 'gif',
  webp: 'webp',
  heic: 'heic',
  heif: 'heic',
  hif: 'heic',
  avif: 'avif',
  bmp: 'bmp',
  tif: 'tiff',
  tiff: 'tiff',
  ico: 'ico',
  jxl: 'jxl',
}

const MIME_FORMATS: Record<string, ImageFormat> = {
  'image/png': 'png',
  'image/jpeg': 'jpeg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/heic': 'heic',
  'image/heif': 'heic',
  'image/heic-sequence': 'heic',
  'image/heif-sequence': 'heic',
  'image/avif': 'avif',
  'image/bmp': 'bmp',
  'image/x-ms-bmp': 'bmp',
  'image/x-bmp': 'bmp',
  'image/tiff': 'tiff',
  'image/x-icon': 'ico',
  'image/vnd.microsoft.icon': 'ico',
  'image/jxl': 'jxl',
}

/** How many leading bytes {@link sniffImageFormat} needs to recognise every format it knows. */
export const IMAGE_SIGNATURE_BYTES = 64

/** The file input's accept list: the accepted types first, then the formats converted on attach. */
export const IMAGE_INPUT_ACCEPT = [
  ...IMAGE_ATTACHMENT_MIME_TYPES,
  ...CONVERTIBLE_MIME_TYPES,
  ...Object.keys(EXTENSION_FORMATS).map((extension) => `.${extension}`),
].join(',')

function extensionOf(name: string): string {
  const dot = name.lastIndexOf('.')
  return dot === -1 ? '' : name.slice(dot + 1).toLowerCase()
}

export function isAcceptedImageMimeType(type: string): type is AcceptedImageMimeType {
  return (IMAGE_ATTACHMENT_MIME_TYPES as readonly string[]).includes(type)
}

/** The format a file claims by its MIME type, or failing that its extension. */
export function claimedImageFormat(file: { name: string; type: string }): ImageFormat {
  return MIME_FORMATS[file.type.toLowerCase()] ?? EXTENSION_FORMATS[extensionOf(file.name)] ?? 'unknown'
}

/** Browsers often report HEIC and other less common images with an empty or generic type. */
function hasGenericType(type: string): boolean {
  return type === '' || type === 'application/octet-stream'
}

/**
 * Whether a file goes to the image attachments rather than the agent's files, judged without reading it:
 * a type the server accepts, a raster type that can be converted, or a generic type with an image extension.
 * Other images (SVG, PSD, camera raw) stay ordinary files, as they always were.
 */
export function isImageAttachmentCandidate(file: { name: string; type: string }): boolean {
  const type = file.type.toLowerCase()
  if (isAcceptedImageMimeType(type) || CONVERTIBLE_MIME_TYPES.has(type)) return true
  return hasGenericType(type) && extensionOf(file.name) in EXTENSION_FORMATS
}

/** Whether a file with no useful type or extension is still worth reading to check for an image signature. */
export function needsImageSignatureCheck(file: { name: string; type: string }): boolean {
  return hasGenericType(file.type.toLowerCase()) && !isImageAttachmentCandidate(file)
}

function ascii(bytes: Uint8Array, start: number, length: number): string {
  let text = ''
  for (let index = start; index < start + length && index < bytes.length; index++)
    text += String.fromCharCode(bytes[index]!)
  return text
}

const HEIC_BRANDS = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis', 'hevm', 'hevs', 'mif1', 'msf1', 'heif'])
const AVIF_BRANDS = new Set(['avif', 'avis'])

/** The brands of an ISO base media file's leading `ftyp` box, major brand first. */
function ftypBrands(bytes: Uint8Array): string[] {
  if (bytes.length < 16 || ascii(bytes, 4, 4) !== 'ftyp') return []
  const boxSize = ((bytes[0]! << 24) | (bytes[1]! << 16) | (bytes[2]! << 8) | bytes[3]!) >>> 0
  const end = Math.min(boxSize || bytes.length, bytes.length)
  const brands = [ascii(bytes, 8, 4)]
  for (let offset = 16; offset + 4 <= end; offset += 4) brands.push(ascii(bytes, offset, 4))
  return brands
}

/** The format a file's leading bytes show, whatever its name or reported type say. */
export function sniffImageFormat(bytes: Uint8Array): ImageFormat {
  const at = (index: number) => bytes[index]
  if (at(0) === 0x89 && ascii(bytes, 1, 3) === 'PNG') return 'png'
  if (at(0) === 0xff && at(1) === 0xd8 && at(2) === 0xff) return 'jpeg'
  if (ascii(bytes, 0, 4) === 'GIF8') return 'gif'
  if (ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') return 'webp'
  const brands = ftypBrands(bytes)
  // AVIF files often name mif1 as their major brand, so an AVIF brand anywhere wins.
  if (brands.some((brand) => AVIF_BRANDS.has(brand))) return 'avif'
  if (brands.some((brand) => HEIC_BRANDS.has(brand))) return 'heic'
  if (brands.includes('jxl ') || (at(0) === 0xff && at(1) === 0x0a)) return 'jxl'
  if (ascii(bytes, 0, 2) === 'BM') return 'bmp'
  if (ascii(bytes, 0, 4) === 'II*\0' || ascii(bytes, 0, 4) === 'MM\0*') return 'tiff'
  if (at(0) === 0 && at(1) === 0 && at(2) === 1 && at(3) === 0) return 'ico'
  return 'unknown'
}

/** GIFs with more than one frame. A GIF that cannot be walked counts as animated, so it is left alone. */
function isAnimatedGif(bytes: Uint8Array): boolean {
  if (bytes.length < 13) return true
  let offset = 13
  const packed = bytes[10]!
  if (packed & 0x80) offset += 3 * 2 ** ((packed & 0x07) + 1)
  const skipSubBlocks = () => {
    while (offset < bytes.length) {
      const size = bytes[offset]!
      offset += 1
      if (size === 0) return
      offset += size
    }
  }
  let frames = 0
  while (offset < bytes.length) {
    const block = bytes[offset]!
    if (block === 0x3b) return frames > 1
    if (block === 0x21) {
      offset += 2
      skipSubBlocks()
    } else if (block === 0x2c) {
      frames += 1
      if (frames > 1) return true
      if (offset + 10 > bytes.length) return true
      const local = bytes[offset + 9]!
      offset += 10
      if (local & 0x80) offset += 3 * 2 ** ((local & 0x07) + 1)
      offset += 1 // LZW minimum code size
      skipSubBlocks()
    } else {
      return true
    }
  }
  return frames > 1
}

/** PNGs with an animation control chunk before their image data (APNG). */
function isAnimatedPng(bytes: Uint8Array): boolean {
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const length =
      ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
    const type = ascii(bytes, offset + 4, 4)
    if (type === 'acTL') return true
    if (type === 'IDAT' || type === 'IEND') return false
    offset += 12 + length
  }
  return false
}

/** WebPs whose extended header sets the animation flag. */
function isAnimatedWebp(bytes: Uint8Array): boolean {
  return ascii(bytes, 12, 4) === 'VP8X' && ((bytes[20] ?? 0) & 0x02) !== 0
}

/** Animated images keep every frame only if they are left untouched; re-encoding would keep the first frame. */
export function isAnimatedImage(format: ImageFormat, bytes: Uint8Array): boolean {
  if (format === 'gif') return isAnimatedGif(bytes)
  if (format === 'png') return isAnimatedPng(bytes)
  if (format === 'webp') return isAnimatedWebp(bytes)
  return false
}

/**
 * JPEGs carrying an EXIF block. Their location data and rotation flag must not reach the model, so they are
 * always re-encoded, which drops the metadata and bakes the rotation into the pixels.
 */
export function jpegHasExif(bytes: Uint8Array): boolean {
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false
    const marker = bytes[offset + 1]!
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xda || marker === 0xd9) return false
    const length = (bytes[offset + 2]! << 8) | bytes[offset + 3]!
    if (marker === 0xe1 && ascii(bytes, offset + 4, 6) === 'Exif\0\0') return true
    offset += 2 + length
  }
  return false
}

/** JPEGs carrying an APP1 (EXIF or XMP) or APP13 (IPTC) block, any of which can hold location data. */
function jpegHasMetadata(bytes: Uint8Array): boolean {
  let offset = 2
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return false
    const marker = bytes[offset + 1]!
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2
      continue
    }
    if (marker === 0xda || marker === 0xd9) return false
    if (marker === 0xe1 || marker === 0xed) return true
    offset += 2 + ((bytes[offset + 2]! << 8) | bytes[offset + 3]!)
  }
  return false
}

/** XMP or text naming a place: EXIF GPS fields, or the IPTC location fields (city, country and the like). */
const PLACE_TEXT = /GPS|Location|City|Country|Province|Sublocation/i

/**
 * Whether a PNG text chunk could hold a location. macOS writes plain XMP (pixel size, "Screenshot") into
 * some screenshots, which holds none; only text naming a place, or compressed text that cannot be read
 * cheaply, counts.
 */
function pngTextMayHoldLocation(type: string, bytes: Uint8Array, start: number, length: number): boolean {
  if (type === 'zTXt') return true
  const end = Math.min(start + length, bytes.length)
  const keywordEnd = bytes.indexOf(0, start)
  if (keywordEnd === -1 || keywordEnd >= end) return true
  // iTXt: keyword, null, compression flag, method, language, translated keyword, text.
  if (type === 'iTXt' && bytes[keywordEnd + 1] !== 0) return true
  return PLACE_TEXT.test(ascii(bytes, keywordEnd + 1, end - keywordEnd - 1))
}

/**
 * Whether a raw EXIF (TIFF) block holds a GPS position or a rotation. macOS puts EXIF in every
 * screenshot, but only its pixel size and "Screenshot"; that holds no location and changes nothing.
 * A block that cannot be read counts, to be safe.
 */
export function exifMayHoldLocationOrRotation(bytes: Uint8Array, start: number, length: number): boolean {
  const end = Math.min(start + length, bytes.length)
  if (end - start < 8) return true
  const order = ascii(bytes, start, 2)
  if (order !== 'II' && order !== 'MM') return true
  const little = order === 'II'
  const u16 = (at: number) => (little ? bytes[at]! | (bytes[at + 1]! << 8) : (bytes[at]! << 8) | bytes[at + 1]!)
  const u32 = (at: number) =>
    (little
      ? bytes[at]! | (bytes[at + 1]! << 8) | (bytes[at + 2]! << 16) | (bytes[at + 3]! << 24)
      : (bytes[at]! << 24) | (bytes[at + 1]! << 16) | (bytes[at + 2]! << 8) | bytes[at + 3]!) >>> 0
  const ifd = start + u32(start + 4)
  if (ifd + 2 > end) return true
  const count = u16(ifd)
  if (ifd + 2 + count * 12 > end) return true
  for (let index = 0; index < count; index++) {
    const entry = ifd + 2 + index * 12
    const tag = u16(entry)
    if (tag === 0x8825) return true // GPS IFD
    if (tag === 0x0112 && u16(entry + 8) !== 1) return true // orientation other than upright
  }
  return false
}

/** PNGs with EXIF holding a position or rotation, or text that could name a place. */
function pngHasMetadata(bytes: Uint8Array): boolean {
  let offset = 8
  while (offset + 8 <= bytes.length) {
    const length =
      ((bytes[offset]! << 24) | (bytes[offset + 1]! << 16) | (bytes[offset + 2]! << 8) | bytes[offset + 3]!) >>> 0
    const type = ascii(bytes, offset + 4, 4)
    if (type === 'eXIf' && exifMayHoldLocationOrRotation(bytes, offset + 8, length)) return true
    if (
      (type === 'iTXt' || type === 'tEXt' || type === 'zTXt') &&
      pngTextMayHoldLocation(type, bytes, offset + 8, length)
    )
      return true
    if (type === 'IEND') return false
    offset += 12 + length
  }
  return false
}

/**
 * Whether a file the server accepts as it is carries EXIF or XMP metadata, which can hold the GPS location
 * and a rotation flag. Such a file is always re-encoded, which drops the metadata and bakes the rotation
 * into the pixels, so it never goes up untouched.
 */
export function hasEmbeddedMetadata(format: ImageFormat, bytes: Uint8Array): boolean {
  if (format === 'jpeg') return jpegHasMetadata(bytes)
  if (format === 'png') return pngHasMetadata(bytes)
  // WebP's extended header flags its EXIF (0x08) and XMP (0x04) chunks.
  if (format === 'webp') return ascii(bytes, 12, 4) === 'VP8X' && ((bytes[20] ?? 0) & 0x0c) !== 0
  return false
}

/** The name a converted image goes by: the original name with the extension of its new format. */
export function renameForMimeType(name: string, mimeType: AcceptedImageMimeType): string {
  const extension = mimeType === 'image/jpeg' ? 'jpg' : mimeType.slice('image/'.length)
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name || 'image'
  return `${base}.${extension}`
}
