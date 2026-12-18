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

/** Names the chosen files that could not be read as images, so none disappears without a word. */
export function unreadableImagesNotice(names: string[]): string | null {
  if (names.length === 0) return null
  return names.length === 1
    ? `Could not read ${names[0]} as an image. Try saving it as JPEG or PNG.`
    : `Could not read these files as images: ${names.join(', ')}. Try saving them as JPEG or PNG.`
}

/** Names the chosen images whose preparation failed for a reason other than the file, which a retry may fix. */
export function unpreparedImagesNotice(names: string[]): string | null {
  if (names.length === 0) return null
  return names.length === 1
    ? `Could not prepare ${names[0]} for upload. Check your connection and attach it again.`
    : `Could not prepare these images for upload: ${names.join(', ')}. Check your connection and attach them again.`
}

/** An attached image's size for its thumbnail: kilobytes under a megabyte, so small images do not read "0 MB". */
export function formatImageSize(bytes: number): string {
  return bytes < 1024 * 1024 ? `${Math.max(1, Math.round(bytes / 1024))} KB` : formatImageAttachmentMegabytes(bytes)
}

/** Describes an attached image as it will upload, and what it was before when preparing it changed it. */
export function preparedImageDescription(
  file: { name: string; size: number },
  original?: { name: string; size: number }
): string {
  const uploaded = `${file.name}, ${formatImageSize(file.size)}`
  if (!original || (original.name === file.name && original.size === file.size)) return uploaded
  return `${uploaded} to upload (was ${original.name}, ${formatImageSize(original.size)})`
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
