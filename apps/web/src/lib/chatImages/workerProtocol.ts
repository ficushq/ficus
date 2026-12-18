import type { ProcessedImage } from './process'

export interface ImageWorkerRequest {
  id: number
  file: File
}

export type ImageWorkerResponse =
  { id: number; ok: true; result: ProcessedImage } | { id: number; ok: false; undecodable: boolean; message: string }
