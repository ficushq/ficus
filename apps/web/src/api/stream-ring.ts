import { apiFetch } from './client'

export type StreamStatus = {
  available: boolean
  url: string | null
  signed: boolean
  connected: boolean
  paperId: string | null
  problem: string | null
  received: string | null
  delivered: string | null
}
export const getStreamRing = () => apiFetch<StreamStatus>('/stream-ring')
export const connectStream = () => apiFetch<{ url: string }>('/stream-ring/connect', { method: 'POST' })
export const saveStream = (input: { secret?: string; paperId: string | null }) =>
  apiFetch('/stream-ring', { method: 'PUT', body: JSON.stringify(input) })
export const removeStream = () => apiFetch<{ ok: true; revoked: boolean }>('/stream-ring', { method: 'DELETE' })
