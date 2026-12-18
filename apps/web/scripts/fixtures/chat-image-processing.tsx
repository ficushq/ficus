/**
 * Fixture for check-chat-image-processing.ts: an agent chat composer with the real image preparation
 * (worker, HEIC decoder, canvas encoding), whose uploads land in window.uploadedImages. It also exposes
 * that preparation to the check directly, with helpers that make realistic test images in the page:
 * a phone photo with EXIF rotation and GPS, a text-heavy Retina screenshot, a BMP and an animated GIF.
 */
import { createRoot } from 'react-dom/client'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import type { ImageContent } from '../../src/api/images'
import { ChatView } from '../../src/components/ChatView'
import { PermissionsProvider } from '../../src/hooks/usePermissions'
import { jpegHasExif } from '../../src/lib/chatImages/format'
import { prepareChatImage } from '../../src/lib/chatImages/prepare'
import '../../src/index.css'

export interface PreparedSummary {
  ok: boolean
  name: string
  type: string
  size: number
  width: number
  height: number
  exif: boolean
  /** RGB at the centre of each quadrant of the result: top left, top right, bottom left, bottom right. */
  quadrants: [number, number, number][]
  milliseconds: number
  /** The result as a data URL, only when asked for, for screenshots. */
  dataUrl?: string
}

function canvas(width: number, height: number) {
  const element = document.createElement('canvas')
  element.width = width
  element.height = height
  return { element, context: element.getContext('2d')! }
}

function toBlob(element: HTMLCanvasElement, type: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) =>
    element.toBlob((blob) => (blob ? resolve(blob) : reject(new Error(`could not encode ${type}`))), type, quality)
  )
}

/** A minimal EXIF block: orientation 6 (the camera was turned 90 degrees clockwise) and a GPS latitude. */
function exifSegment(): Uint8Array<ArrayBuffer> {
  const tiff: number[] = []
  const u16 = (value: number) => tiff.push((value >> 8) & 0xff, value & 0xff)
  const u32 = (value: number) =>
    tiff.push((value >>> 24) & 0xff, (value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff)
  /** A 12-byte IFD entry: tag, type, count, then the value or the offset of the value. */
  const entry = (tag: number, type: number, count: number, value: () => void) => {
    u16(tag)
    u16(type)
    u32(count)
    value()
  }
  tiff.push(0x4d, 0x4d, 0, 0x2a) // big-endian TIFF header
  u32(8)
  // IFD0 at 8: Orientation, GPS IFD pointer.
  u16(2)
  entry(0x0112, 3, 1, () => {
    u16(6)
    u16(0)
  })
  entry(0x8825, 4, 1, () => u32(8 + 2 + 2 * 12 + 4))
  u32(0)
  // GPS IFD: latitude reference and latitude (40 deg 26' 46").
  const gpsStart = tiff.length
  u16(2)
  entry(1, 2, 2, () => tiff.push(0x4e, 0, 0, 0))
  entry(2, 5, 3, () => u32(gpsStart + 2 + 2 * 12 + 4))
  u32(0)
  for (const value of [40, 26, 46]) {
    u32(value)
    u32(1)
  }
  const payload = [...'Exif\0\0'].map((c) => c.charCodeAt(0)).concat(tiff)
  const length = payload.length + 2
  return new Uint8Array([0xff, 0xe1, length >> 8, length & 0xff, ...payload])
}

/** Fills a canvas like a photo: four coloured quadrants (to follow the rotation) under fine noise, which JPEG cannot compress away. */
function paintPhoto(context: CanvasRenderingContext2D, width: number, height: number) {
  const colours = ['#d03020', '#30b040', '#2040d0', '#f0f0e0']
  colours.forEach((colour, index) => {
    context.fillStyle = colour
    context.fillRect((index % 2) * (width / 2), Math.floor(index / 2) * (height / 2), width / 2, height / 2)
  })
  const pixels = context.getImageData(0, 0, width, height)
  let seed = 7
  for (let index = 0; index < pixels.data.length; index += 4) {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff
    const noise = (seed % 41) - 20
    pixels.data[index] += noise
    pixels.data[index + 1] += noise
    pixels.data[index + 2] += noise
  }
  context.putImageData(pixels, 0, 0)
}

/** A 12 MP phone JPEG, landscape as stored, with EXIF orientation 6 and GPS, as an iPhone or Android camera writes it. */
async function phonePhoto(quality: number): Promise<Blob> {
  const { element, context } = canvas(4032, 3024)
  paintPhoto(context, 4032, 3024)
  const jpeg = new Uint8Array(await (await toBlob(element, 'image/jpeg', quality)).arrayBuffer())
  return new Blob([jpeg.slice(0, 2), exifSegment(), jpeg.slice(2)], { type: 'image/jpeg' })
}

/** A Retina screenshot of a code editor beside a settings panel: dense small text on flat colours. */
async function textScreenshot(): Promise<Blob> {
  const { element, context } = canvas(2880, 1800)
  context.fillStyle = '#1e1e1e'
  context.fillRect(0, 0, 2880, 1800)
  context.font = '26px monospace'
  for (let line = 0; line < 64; line++) {
    context.fillStyle = line % 7 === 0 ? '#c678dd' : '#d4d4d4'
    context.fillText(
      `${String(line + 1).padStart(3)}  const result${line} = await prepareChatImage(files[${line}], runners) // ${'keep text sharp '.repeat(line % 4)}`,
      40,
      50 + line * 27
    )
  }
  context.fillStyle = '#f5f5f5'
  context.fillRect(1950, 120, 880, 900)
  context.font = '24px sans-serif'
  context.fillStyle = '#222222'
  for (let row = 0; row < 28; row++)
    context.fillText(`Setting ${row + 1}: the quick brown fox jumps over the lazy dog`, 1970, 170 + row * 30)
  return toBlob(element, 'image/png')
}

/** A 24-bit BMP of the quadrant pattern, which the server does not accept. */
async function bitmap(): Promise<Blob> {
  const width = 400
  const height = 300
  const { context } = canvas(width, height)
  paintPhoto(context, width, height)
  const pixels = context.getImageData(0, 0, width, height).data
  const rowSize = Math.ceil((width * 3) / 4) * 4
  const data = new Uint8Array(54 + rowSize * height)
  const view = new DataView(data.buffer)
  data.set([0x42, 0x4d])
  view.setUint32(2, data.length, true)
  view.setUint32(10, 54, true)
  view.setUint32(14, 40, true)
  view.setInt32(18, width, true)
  view.setInt32(22, height, true)
  view.setUint16(26, 1, true)
  view.setUint16(28, 24, true)
  for (let y = 0; y < height; y++)
    for (let x = 0; x < width; x++) {
      const source = ((height - 1 - y) * width + x) * 4
      const target = 54 + y * rowSize + x * 3
      data[target] = pixels[source + 2]
      data[target + 1] = pixels[source + 1]
      data[target + 2] = pixels[source]
    }
  return new Blob([data], { type: 'image/bmp' })
}

/** A two-frame 1x1 GIF: animated, so it must go up untouched. */
function animatedGif(): Blob {
  const frame = [0x21, 0xf9, 4, 0, 10, 0, 0, 0, 0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 2, 0x44, 0x01, 0]
  const header = [...'GIF89a'].map((c) => c.charCodeAt(0))
  return new Blob(
    [new Uint8Array([...header, 1, 0, 1, 0, 0x80, 0, 0, 0, 0, 0, 255, 255, 255, ...frame, ...frame, 0x3b])],
    {
      type: 'image/gif',
    }
  )
}

async function summarize(file: File, started: number, withDataUrl: boolean): Promise<PreparedSummary> {
  const prepared = await prepareChatImage(file)
  const milliseconds = Math.round(performance.now() - started)
  if (!prepared.ok)
    return {
      ok: false,
      name: prepared.name,
      type: '',
      size: 0,
      width: 0,
      height: 0,
      exif: false,
      quadrants: [],
      milliseconds,
    }
  const bytes = new Uint8Array(await prepared.file.arrayBuffer())
  const bitmap = await createImageBitmap(prepared.file)
  const { context } = canvas(bitmap.width, bitmap.height)
  context.drawImage(bitmap, 0, 0)
  const quadrants = [
    [0.25, 0.25],
    [0.75, 0.25],
    [0.25, 0.75],
    [0.75, 0.75],
  ].map(([x, y]) => {
    const [r, g, b] = context.getImageData(Math.floor(bitmap.width * x), Math.floor(bitmap.height * y), 1, 1).data
    return [r, g, b] as [number, number, number]
  })
  const dataUrl = withDataUrl
    ? await new Promise<string>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(reader.result as string)
        reader.readAsDataURL(prepared.file)
      })
    : undefined
  return {
    ok: true,
    name: prepared.file.name,
    type: prepared.mimeType,
    size: prepared.file.size,
    width: bitmap.width,
    height: bitmap.height,
    exif: prepared.mimeType === 'image/jpeg' && jpegHasExif(bytes),
    quadrants,
    milliseconds,
    dataUrl,
  }
}

const generators = { phonePhoto, textScreenshot, bitmap, animatedGif: async () => animatedGif() }

const api = {
  /** Makes a test image in the page and returns its size, so the check can report the original. */
  async make(kind: keyof typeof generators, name: string, quality = 0.85): Promise<number> {
    const blob = kind === 'phonePhoto' ? await phonePhoto(quality) : await generators[kind]()
    made.set(name, new File([blob], name, { type: blob.type }))
    return blob.size
  },
  /** Prepares a test image made in the page. */
  prepareMade(name: string, withDataUrl = false) {
    return summarize(made.get(name)!, performance.now(), withDataUrl)
  },
  /** Prepares a file the check read from disk, as the composer would get it from a picker. */
  prepareBytes(base64: string, name: string, type: string, withDataUrl = false) {
    const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
    return summarize(new File([bytes], name, { type }), performance.now(), withDataUrl)
  },
}
const made = new Map<string, File>()

declare global {
  interface Window {
    chatImages: typeof api
    uploadedImages: ImageContent[]
    sentMessages: { text: string; imageIds?: string[] }[]
  }
}
window.chatImages = api
window.uploadedImages = []
window.sentMessages = []

function Fixture() {
  return (
    <div className="fixed inset-0 flex flex-col bg-page text-primary md:p-4">
      <p className="p-2 text-xs text-secondary">Chat image processing fixture ready</p>
      <ChatView
        items={[]}
        agentId="agent-fixture"
        onSend={(text, imageIds) => {
          window.sentMessages.push({ text, imageIds })
        }}
        header={<span className="text-sm font-medium">Engineer</span>}
        dependencies={{
          useImageSrcsHook: () => ({}),
          useVoiceEnabledHook: () => false,
          uploadImages: async (images) => {
            window.uploadedImages.push(...images)
            return images.map((_, index) => `image-${window.uploadedImages.length - images.length + index}`)
          },
        }}
      />
    </div>
  )
}

const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
createRoot(document.getElementById('root')!).render(
  <MemoryRouter initialEntries={['/chat/agent-fixture']}>
    <QueryClientProvider client={cache}>
      <PermissionsProvider
        usePermissions={() => ({
          permissions: ['*'],
          identity: { type: 'user', userId: 'user-fixture' },
          can: () => true,
          isLoading: false,
          isError: false,
        })}
      >
        <Fixture />
      </PermissionsProvider>
    </QueryClientProvider>
  </MemoryRouter>
)
