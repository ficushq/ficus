import { IMAGE_SIGNATURE_BYTES, isImageAttachmentCandidate, needsImageSignatureCheck, sniffImageFormat } from './format'

export interface SplitFiles {
  /** Files to attach as images, converted on attach when the server does not take their format. */
  images: File[]
  /** Everything else, attached as files for the agent. */
  others: File[]
}

async function hasImageSignature(file: File): Promise<boolean> {
  try {
    const head = new Uint8Array(await file.slice(0, IMAGE_SIGNATURE_BYTES).arrayBuffer())
    return sniffImageFormat(head) !== 'unknown'
  } catch {
    return false
  }
}

/**
 * Splits picked, dropped or pasted files into images and other files, keeping their order. Most files
 * are judged by type and extension and split right away; only a file with a generic type and an unknown
 * extension (as some browsers report HEIC) has its first bytes read, and then the split arrives later.
 */
export function splitImageFiles(files: File[], onSplit: (split: SplitFiles) => void): void {
  if (!files.some(needsImageSignatureCheck)) {
    onSplit({
      images: files.filter(isImageAttachmentCandidate),
      others: files.filter((file) => !isImageAttachmentCandidate(file)),
    })
    return
  }
  void Promise.all(
    files.map(
      async (file) =>
        isImageAttachmentCandidate(file) || (needsImageSignatureCheck(file) && (await hasImageSignature(file)))
    )
  ).then((isImage) =>
    onSplit({
      images: files.filter((_, index) => isImage[index]),
      others: files.filter((_, index) => !isImage[index]),
    })
  )
}
