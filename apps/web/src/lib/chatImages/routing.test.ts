import { describe, expect, test } from 'bun:test'
import { splitImageFiles, type SplitFiles } from './routing'

const ascii = (text: string) => [...text].map((c) => c.charCodeAt(0))
const HEIC_HEAD = new Uint8Array([0, 0, 0, 24, ...ascii('ftypheic'), 0, 0, 0, 0, ...ascii('mif1heic')])

const names = (split: SplitFiles) => ({
  images: split.images.map((file) => file.name),
  others: split.others.map((file) => file.name),
})

describe('splitImageFiles', () => {
  test('splits by type and extension right away when no file needs reading', () => {
    let split: SplitFiles | undefined
    splitImageFiles(
      [
        new File(['a'], 'shot.png', { type: 'image/png' }),
        new File(['b'], 'report.pdf', { type: 'application/pdf' }),
        new File(['c'], 'IMG_0001.HEIC', { type: '' }),
        new File(['d'], 'logo.svg', { type: 'image/svg+xml' }),
      ],
      (result) => (split = result)
    )
    expect(split && names(split)).toEqual({ images: ['shot.png', 'IMG_0001.HEIC'], others: ['report.pdf', 'logo.svg'] })
  })

  test('reads the first bytes of a file with no type or extension, and keeps the original order', async () => {
    const split = await new Promise<SplitFiles>((resolve) =>
      splitImageFiles(
        [
          new File(['%PDF-1.7'], 'download', { type: '' }),
          new File([HEIC_HEAD], 'IMG_0002', { type: 'application/octet-stream' }),
          new File(['a'], 'shot.png', { type: 'image/png' }),
        ],
        resolve
      )
    )
    expect(names(split)).toEqual({ images: ['IMG_0002', 'shot.png'], others: ['download'] })
  })
})
