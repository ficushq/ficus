import { randomUUID } from 'crypto'
import { getSecretStore } from '../secrets'
import { adminHasPasskey } from './admin-users'

/** The password last accepted, and the random id that stands for it outside this file. */
let accepted: { password: string; id: string } | null = null

/** An id for connections opened with the instance password, so they never hold it or its hash. */
export function bootstrapCredentialId(password: string): string {
  if (accepted?.password !== password) accepted = { password, id: randomUUID() }
  return accepted.id
}

/** Whether the instance password behind `id` still signs in: unchanged, and no admin has a passkey. */
export async function isBootstrapCredentialCurrent(id: string): Promise<boolean> {
  if (accepted?.id !== id || getSecretStore().get('FICUS_PASSWORD') !== accepted.password) return false
  return !(await adminHasPasskey())
}
