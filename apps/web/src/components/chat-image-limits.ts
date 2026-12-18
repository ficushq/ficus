import {
  ATTACHMENTS_TOO_LARGE_CODE,
  formatImageAttachmentMegabytes,
  MAX_IMAGE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES,
} from '@ficus/shared'

const PER_IMAGE_LIMIT = formatImageAttachmentMegabytes(MAX_IMAGE_ATTACHMENT_BYTES)
const PER_MESSAGE_LIMIT = formatImageAttachmentMegabytes(MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES)

/** Splits chosen images into those small enough to attach and those the server would refuse on upload. */
export function splitOversizedImages(files: File[]): { fitting: File[]; oversized: File[] } {
  const fitting: File[] = []
  const oversized: File[] = []
  for (const file of files) (file.size > MAX_IMAGE_ATTACHMENT_BYTES ? oversized : fitting).push(file)
  return { fitting, oversized }
}

/** Says which chosen images were left out for being over the per-image limit, and what the limit is. */
export function oversizedImagesNotice(oversized: File[]): string | null {
  if (oversized.length === 0) return null
  const named = oversized.map((file) => `${file.name} (${formatImageAttachmentMegabytes(file.size)})`).join(', ')
  return oversized.length === 1
    ? `${named} is too large to attach. Images can be up to ${PER_IMAGE_LIMIT} each.`
    : `These images are too large to attach: ${named}. Images can be up to ${PER_IMAGE_LIMIT} each.`
}

/** Warns, before anything uploads, that the attached images are over the per-message total. */
export function imagesOverTotalWarning(totalBytes: number): string | null {
  if (totalBytes <= MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES) return null
  return `Images can be up to ${PER_IMAGE_LIMIT} each and ${PER_MESSAGE_LIMIT} per message; these add up to ${formatImageAttachmentMegabytes(totalBytes)}. Remove some to send.`
}

/**
 * The server's size refusal, as the person should read it, or null for any other send failure.
 * A size refusal is not fixed by uploading again, so it must not be treated as an invalid attachment.
 */
export function attachmentSizeRefusal(error: unknown): string | null {
  if (!(error instanceof Error)) return null
  const code = (error as { code?: unknown }).code
  const message = error.message.replace(/^API error: \d+: /, '')
  return code === ATTACHMENTS_TOO_LARGE_CODE || message.includes('The attachments are too large') ? message : null
}
