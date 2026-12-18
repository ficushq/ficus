import { describe, expect, test } from 'bun:test'
import {
  IMAGE_INPUT_ACCEPT,
  hasEmbeddedMetadata,
  claimedImageFormat,
  isAnimatedImage,
  isImageAttachmentCandidate,
  jpegHasExif,
  needsImageSignatureCheck,
  renameForMimeType,
  sniffImageFormat,
} from './format'

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))

const bytes = (...parts: (string | number[])[]) =>
  new Uint8Array(parts.flatMap((part) => (typeof part === 'string' ? [...part].map((c) => c.charCodeAt(0)) : part)))

/** An ISO base media `ftyp` box with a major brand and compatible brands, as HEIC and AVIF files start. */
function ftyp(major: string, ...compatible: string[]) {
  const size = 16 + compatible.length * 4
  return bytes([0, 0, 0, size], 'ftyp', major, [0, 0, 0, 0], ...compatible, [0, 0, 0, 8], 'meta')
}

/** A GIF with the given number of frames, each a 1x1 image with no colour tables. */
function gif(frames: number) {
  const frame = [0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x4c, 0x01, 0]
  const extension = [0x21, 0xf9, 4, 0, 10, 0, 0, 0]
  return bytes(
    'GIF89a',
    [1, 0, 1, 0, 0, 0, 0],
    ...Array.from({ length: frames }, () => [...extension, ...frame]),
    [0x3b]
  )
}

function pngChunk(type: string, length = 0) {
  return bytes([0, 0, 0, length], type, new Array(length + 4).fill(0))
}

describe('sniffImageFormat', () => {
  test.each([
    ['PNG', bytes([0x89], 'PNG\r\n', [0x1a, 0x0a]), 'png'],
    ['JPEG', bytes([0xff, 0xd8, 0xff, 0xe0]), 'jpeg'],
    ['GIF', bytes('GIF89a'), 'gif'],
    ['WebP', bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '), 'webp'],
    ['iPhone HEIC (heic major brand)', ftyp('heic', 'mif1', 'heic'), 'heic'],
    ['HEIC with only mif1 as major brand', ftyp('mif1', 'mif1', 'heic', 'hevc'), 'heic'],
    ['AVIF with mif1 as major brand', ftyp('mif1', 'mif1', 'avif', 'miaf'), 'avif'],
    ['AVIF', ftyp('avif', 'avif', 'mif1'), 'avif'],
    ['BMP', bytes('BM', [0, 0, 0, 0]), 'bmp'],
    ['little-endian TIFF', bytes('II*', [0]), 'tiff'],
    ['big-endian TIFF', bytes('MM', [0], '*'), 'tiff'],
    ['ICO', bytes([0, 0, 1, 0, 1, 0]), 'ico'],
    ['an MP4 video', ftyp('isom', 'isom', 'mp42'), 'unknown'],
    ['a PDF', bytes('%PDF-1.7'), 'unknown'],
    ['an empty file', bytes(), 'unknown'],
  ])('%s', (_name, head, format) => {
    expect(sniffImageFormat(head)).toBe(format)
  })
})

describe('which files become image attachments', () => {
  test.each([
    [{ name: 'shot.png', type: 'image/png' }, true],
    [{ name: 'IMG_0001.HEIC', type: '' }, true],
    [{ name: 'IMG_0001.heic', type: 'application/octet-stream' }, true],
    [{ name: 'IMG_0001.heif', type: 'image/heif' }, true],
    [{ name: 'photo', type: 'image/heic' }, true],
    [{ name: 'scan.tiff', type: 'image/tiff' }, true],
    [{ name: 'photo.avif', type: 'image/avif' }, true],
    [{ name: 'old.bmp', type: 'image/bmp' }, true],
    // Formats canvas cannot turn into something useful stay files for the agent, as before.
    [{ name: 'logo.svg', type: 'image/svg+xml' }, false],
    [{ name: 'design.psd', type: 'image/vnd.adobe.photoshop' }, false],
    [{ name: 'report.pdf', type: 'application/pdf' }, false],
    [{ name: 'notes.heic.txt', type: 'text/plain' }, false],
    [{ name: 'IMG_0001', type: '' }, false],
  ])('%o is an image attachment: %p', (file, expected) => {
    expect(isImageAttachmentCandidate(file)).toBe(expected)
  })

  test('only files with a generic type and no known extension are read for a signature', () => {
    expect(needsImageSignatureCheck({ name: 'IMG_0001', type: '' })).toBe(true)
    expect(needsImageSignatureCheck({ name: 'blob', type: 'application/octet-stream' })).toBe(true)
    expect(needsImageSignatureCheck({ name: 'IMG_0001.HEIC', type: '' })).toBe(false)
    expect(needsImageSignatureCheck({ name: 'report.pdf', type: 'application/pdf' })).toBe(false)
  })

  test('the claimed format comes from the type, else the extension', () => {
    expect(claimedImageFormat({ name: 'a.png', type: 'image/heic' })).toBe('heic')
    expect(claimedImageFormat({ name: 'IMG_1.HEIC', type: '' })).toBe('heic')
    expect(claimedImageFormat({ name: 'scan.TIF', type: '' })).toBe('tiff')
    expect(claimedImageFormat({ name: 'file', type: '' })).toBe('unknown')
  })

  test('the image picker offers the accepted types first and the converted formats too', () => {
    const accepted = IMAGE_INPUT_ACCEPT.split(',')
    expect(accepted.slice(0, 4)).toEqual(['image/png', 'image/jpeg', 'image/gif', 'image/webp'])
    expect(accepted).toEqual(expect.arrayContaining(['image/heic', 'image/heif', '.heic', '.heif', 'image/avif']))
  })
})

describe('isAnimatedImage', () => {
  test('a GIF with one frame is still, with two it is animated', () => {
    expect(isAnimatedImage('gif', gif(1))).toBe(false)
    expect(isAnimatedImage('gif', gif(2))).toBe(true)
  })

  test('a GIF that cannot be walked is treated as animated so it is left alone', () => {
    expect(isAnimatedImage('gif', bytes('GIF89a', [1, 0, 1, 0, 0, 0, 0], [0x99]))).toBe(true)
  })

  test('a PNG is animated when an acTL chunk comes before its image data', () => {
    const signature = bytes([0x89], 'PNG\r\n', [0x1a, 0x0a])
    const still = new Uint8Array([...signature, ...pngChunk('IHDR', 13), ...pngChunk('IDAT', 2), ...pngChunk('IEND')])
    const animated = new Uint8Array([
      ...signature,
      ...pngChunk('IHDR', 13),
      ...pngChunk('acTL', 8),
      ...pngChunk('IDAT', 2),
    ])
    expect(isAnimatedImage('png', still)).toBe(false)
    expect(isAnimatedImage('png', animated)).toBe(true)
  })

  test('a WebP is animated when its extended header sets the animation flag', () => {
    const header = (flags: number) => bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0, flags])
    expect(isAnimatedImage('webp', header(0x02))).toBe(true)
    expect(isAnimatedImage('webp', header(0x10))).toBe(false)
    expect(isAnimatedImage('webp', bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '))).toBe(false)
  })

  test('other formats are never treated as animated', () => {
    expect(isAnimatedImage('heic', ftyp('heic', 'heic'))).toBe(false)
  })
})

describe('jpegHasExif', () => {
  const jfif = [0xff, 0xe0, 0, 16, ...bytes('JFIF', [0]), ...new Array(9).fill(0)]
  const exif = [0xff, 0xe1, 0, 14, ...bytes('Exif', [0, 0]), 0, 0, 0, 0, 0, 0]
  const scan = [0xff, 0xda, 0, 2]

  test('finds an EXIF block after other application segments', () => {
    expect(jpegHasExif(new Uint8Array([0xff, 0xd8, ...jfif, ...exif, ...scan]))).toBe(true)
  })

  test('stops at the image data, so a JPEG without EXIF is eligible to stay as it is', () => {
    expect(jpegHasExif(new Uint8Array([0xff, 0xd8, ...jfif, ...scan, ...exif]))).toBe(false)
  })
})

test('renameForMimeType gives a converted file the extension of its new format', () => {
  expect(renameForMimeType('IMG_0001.HEIC', 'image/jpeg')).toBe('IMG_0001.jpg')
  expect(renameForMimeType('scan.tiff', 'image/png')).toBe('scan.png')
  expect(renameForMimeType('photo', 'image/webp')).toBe('photo.webp')
  expect(renameForMimeType('', 'image/jpeg')).toBe('image.jpg')
})

const MAC_XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description xmlns:exif="http://ns.adobe.com/exif/1.0/"><exif:PixelYDimension>2474</exif:PixelYDimension><exif:UserComment>Screenshot</exif:UserComment></rdf:Description></rdf:RDF></x:xmpmeta>'
const GPS_XMP =
  '<x:xmpmeta xmlns:x="adobe:ns:meta/"><rdf:RDF><rdf:Description><exif:GPSLatitude>40,26.7N</exif:GPSLatitude></rdf:Description></rdf:RDF></x:xmpmeta>'

/** An iTXt chunk with the XMP keyword, as uncompressed text unless asked otherwise. */
function itxt(text: string, compressed = false) {
  const data = bytes('XML:com.adobe.xmp', [0, compressed ? 1 : 0, 0, 0, 0], text)
  return bytes([0, 0, (data.length >> 8) & 0xff, data.length & 0xff], 'iTXt', [...data], [0, 0, 0, 0])
}

type IfdEntry = [tag: number, type: number, count: number, value: number]

/** One 12-byte big-endian IFD entry; a SHORT (type 3) value sits in the first two value bytes. */
function ifdEntry([tag, type, count, value]: IfdEntry): number[] {
  const valueBytes = type === 3 ? [value >> 8, value & 0xff, 0, 0] : [0, 0, value >> 8, value & 0xff]
  return [tag >> 8, tag & 0xff, 0, type, 0, 0, count >> 8, count & 0xff, ...valueBytes]
}

function ifd(entries: IfdEntry[]): number[] {
  return [0, entries.length, ...entries.flatMap(ifdEntry), 0, 0, 0, 0]
}

/** A big-endian TIFF block with the given IFD0 entries, as PNG eXIf chunks and JPEG EXIF hold. */
function tiff(entries: IfdEntry[]): number[] {
  return [...ascii('MM'), 0, 0x2a, 0, 0, 0, 8, ...ifd(entries)]
}

/** What macOS screencapture writes: an Exif IFD pointer whose sub-IFD holds only the pixel size and "Screenshot". */
const MAC_EXIF = [
  ...tiff([[0x8769, 4, 1, 26]]),
  ...ifd([
    [0xa002, 4, 1, 2880],
    [0x9286, 7, 18, 68],
    [0xa003, 4, 1, 1800],
  ]),
  ...ascii('ASCII\0\0\0Screenshot'),
]

function exifChunk(data: number[]) {
  return bytes([0, 0, (data.length >> 8) & 0xff, data.length & 0xff], 'eXIf', data, [0, 0, 0, 0])
}

function textChunk(type: 'tEXt' | 'zTXt', keyword: string, text: string) {
  const data = bytes(keyword, [0], type === 'zTXt' ? [0, 0x78, 0x9c] : [], text)
  return bytes([0, 0, (data.length >> 8) & 0xff, data.length & 0xff], type, [...data], [0, 0, 0, 0])
}

describe('hasEmbeddedMetadata', () => {
  const signature = bytes([0x89], 'PNG\r\n', [0x1a, 0x0a])
  const scan = [0xff, 0xda, 0, 2]

  test.each([
    ['a JPEG with EXIF', 'jpeg', bytes([0xff, 0xd8, 0xff, 0xe1, 0, 8], 'Exif', [0, 0], scan), true],
    ['a JPEG with only XMP', 'jpeg', bytes([0xff, 0xd8, 0xff, 0xe1, 0, 8], 'http', [0, 0], scan), true],
    ['a JPEG with IPTC', 'jpeg', bytes([0xff, 0xd8, 0xff, 0xed, 0, 4, 0, 0], scan), true],
    ['a plain JFIF JPEG', 'jpeg', bytes([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0], scan), false],
    [
      'a macOS screencapture PNG, whose EXIF holds only its size',
      'png',
      new Uint8Array([
        ...signature,
        ...pngChunk('IHDR', 13),
        ...exifChunk(MAC_EXIF),
        ...pngChunk('IDAT', 2),
        ...pngChunk('IEND'),
      ]),
      false,
    ],
    [
      'a PNG whose EXIF has a GPS block',
      'png',
      new Uint8Array([...signature, ...exifChunk(tiff([[0x8825, 4, 1, 26]])), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a PNG whose EXIF rotates it',
      'png',
      new Uint8Array([...signature, ...exifChunk(tiff([[0x0112, 3, 1, 6]])), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a PNG whose EXIF says it is upright',
      'png',
      new Uint8Array([...signature, ...exifChunk(tiff([[0x0112, 3, 1, 1]])), ...pngChunk('IDAT', 2)]),
      false,
    ],
    [
      'a PNG with XMP naming a city (IPTC)',
      'png',
      new Uint8Array([...signature, ...itxt('<photoshop:City>Pittsburgh</photoshop:City>'), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a PNG with a plain text comment',
      'png',
      new Uint8Array([...signature, ...textChunk('tEXt', 'Software', 'Screenshot tool'), ...pngChunk('IDAT', 2)]),
      false,
    ],
    [
      'a PNG with a text chunk naming a location',
      'png',
      new Uint8Array([...signature, ...textChunk('tEXt', 'Comment', 'Location: office'), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a PNG with compressed text',
      'png',
      new Uint8Array([...signature, ...textChunk('zTXt', 'Comment', 'xx'), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a PNG with an unreadable eXIf chunk after its data',
      'png',
      new Uint8Array([...signature, ...pngChunk('IDAT', 2), ...pngChunk('eXIf', 4), ...pngChunk('IEND')]),
      true,
    ],
    [
      'a macOS screenshot, whose XMP holds no location',
      'png',
      new Uint8Array([...signature, ...itxt(MAC_XMP), ...pngChunk('IDAT', 2)]),
      false,
    ],
    [
      'a PNG whose XMP names a GPS position',
      'png',
      new Uint8Array([...signature, ...itxt(GPS_XMP), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a PNG with compressed XMP',
      'png',
      new Uint8Array([...signature, ...itxt(MAC_XMP, true), ...pngChunk('IDAT', 2)]),
      true,
    ],
    [
      'a plain PNG',
      'png',
      new Uint8Array([...signature, ...pngChunk('IHDR', 13), ...pngChunk('IDAT', 2), ...pngChunk('IEND')]),
      false,
    ],
    ['a WebP flagging EXIF', 'webp', bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0, 0x08]), true],
    ['a WebP flagging XMP', 'webp', bytes('RIFF', [0, 0, 0, 0], 'WEBP', 'VP8X', [10, 0, 0, 0, 0x04]), true],
    ['a simple WebP', 'webp', bytes('RIFF', [0, 0, 0, 0], 'WEBPVP8 '), false],
  ] as const)('%s: %p', (_name, format, head, expected) => {
    expect(hasEmbeddedMetadata(format, head)).toBe(expected)
  })
})
