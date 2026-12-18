/**
 * HEIC/HEIF decoding for browsers without native support (everything but Safari), with libheif compiled
 * to WebAssembly. The decoder is about 2 MB, so it is its own chunk, loaded the first time someone
 * attaches a HEIC image that the browser cannot read, never as part of the main bundle.
 */

interface HeifImage {
  get_width(): number
  get_height(): number
  is_primary(): boolean
  display(target: ImageData, callback: (result: ImageData | null) => void): void
  free(): void
}

interface HeifDecoder {
  /** Reads a file, releasing whatever file this decoder read before. */
  decode(bytes: Uint8Array): HeifImage[]
}

interface Libheif {
  HeifDecoder: new () => HeifDecoder
}

/** The decoder itself could not be loaded (a dropped connection, say): the file may be fine, so try again. */
export class HeicDecoderUnavailable extends Error {
  constructor(cause: unknown) {
    super('The HEIC decoder could not be loaded', { cause })
    this.name = 'HeicDecoderUnavailable'
  }
}

let loading: Promise<HeifDecoder> | null = null

function loadDecoder(): Promise<HeifDecoder> {
  loading ??= import('libheif-js/libheif-wasm/libheif-bundle.mjs')
    .then((module) => new (module.default() as Libheif).HeifDecoder())
    .catch((error: unknown) => {
      // Let a later attempt retry.
      loading = null
      throw new HeicDecoderUnavailable(error)
    })
  return loading
}

/**
 * Decodes the primary image of a HEIC/HEIF file to RGBA pixels, with its rotation and mirroring applied.
 * Callers decode one file at a time: the single decoder keeps only the file it read last.
 */
export async function decodeHeic(bytes: Uint8Array): Promise<ImageData> {
  const decoder = await loadDecoder()
  const images = decoder.decode(bytes)
  try {
    const image = images.find((candidate) => candidate.is_primary()) ?? images[0]
    if (!image) throw new Error('The HEIC file holds no image')
    const target = new ImageData(image.get_width(), image.get_height())
    return await new Promise<ImageData>((resolve, reject) => {
      image.display(target, (result) =>
        result ? resolve(result) : reject(new Error('The HEIC image could not be decoded'))
      )
    })
  } finally {
    for (const image of images) image.free()
  }
}
