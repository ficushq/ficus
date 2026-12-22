import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { listSshKeyTypes, type SshKeyType } from '../../api/ssh-host-keys'

const LABELS: Record<SshKeyType, string> = {
  ed25519: 'Ed25519 (default)',
  'mldsa44-ed25519': 'ML-DSA-44 + Ed25519 (post-quantum hybrid)',
}

/**
 * Chooses the type of the key Ficus creates for a machine or remote host. Renders nothing until the
 * server says it can make more than ed25519, and nothing if that request fails.
 */
export function SshKeyTypeSelect({
  value,
  onChange,
  className,
}: {
  value: SshKeyType
  onChange: (value: SshKeyType) => void
  className?: string
}) {
  const { data: keyTypes = [] } = useQuery({
    queryKey: ['ssh-host-keys', 'key-types'],
    queryFn: listSshKeyTypes,
    staleTime: 5 * 60_000,
  })
  if (keyTypes.length < 2) return null
  return (
    <div className="flex flex-col gap-1">
      <select
        aria-label="SSH key type"
        value={value}
        onChange={(e) => onChange(e.target.value as SshKeyType)}
        className={clsx('ficus-field', className)}
      >
        {keyTypes.map((type) => (
          <option key={type} value={type}>
            {LABELS[type]}
          </option>
        ))}
      </select>
      {value === 'mldsa44-ed25519' && (
        <p className="text-xs text-muted">Needs OpenSSH 10.6 or later on the host and in every box that connects.</p>
      )}
    </div>
  )
}
