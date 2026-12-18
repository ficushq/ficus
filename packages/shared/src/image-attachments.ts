export const IMAGE_ATTACHMENT_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const

export const MAX_IMAGE_ATTACHMENT_BYTES = 5 * 1024 * 1024
export const MAX_IMAGE_ATTACHMENTS_TOTAL_BYTES = 10 * 1024 * 1024
export const MAX_IMAGE_ATTACHMENTS_PER_MESSAGE = 100

/** The error code a send refusal names when its images are too large together. */
export const ATTACHMENTS_TOO_LARGE_CODE = 'attachments_too_large'

/** A byte count as people read attachment sizes: megabytes with at most one decimal, for example "12.8 MB". */
export function formatImageAttachmentMegabytes(bytes: number): string {
  return `${Number((bytes / 1024 / 1024).toFixed(1))} MB`
}
