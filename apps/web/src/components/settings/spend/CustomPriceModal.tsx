import { useState } from 'react'
import type { SpendTokenPrices } from '@ficus/shared'
import { Modal } from '../../Modal'
import { isCatalogId, type CompareTargetId, type SavedPrices } from './compareUi'

/** What is being priced: a new entry (no name yet), a saved one, or a catalog model to override. */
export interface PriceDraft {
  id: CompareTargetId
  name: string
  prices: SpendTokenPrices | null
  saved: boolean
}

const FIELDS = [
  { key: 'input', label: 'Uncached input', optional: false },
  { key: 'cacheRead', label: 'Cache read', optional: true },
  { key: 'cacheWrite', label: 'Cache write', optional: true },
  { key: 'output', label: 'Output', optional: false },
] as const satisfies ReadonlyArray<{ key: keyof SpendTokenPrices; label: string; optional: boolean }>

/** Types in a model's token prices. They stay in this browser and never change recorded costs. */
export function CustomPriceModal({
  draft,
  onSave,
  onRemove,
  onClose,
}: {
  draft: PriceDraft
  onSave: (entry: SavedPrices) => void
  onRemove: (id: CompareTargetId) => void
  onClose: () => void
}) {
  const override = isCatalogId(draft.id)
  const [name, setName] = useState(draft.name)
  const [fields, setFields] = useState(() => {
    const text = (price: number | null | undefined) => (price === null || price === undefined ? '' : String(price))
    return {
      input: text(draft.prices?.input),
      cacheRead: text(draft.prices?.cacheRead),
      cacheWrite: text(draft.prices?.cacheWrite),
      output: text(draft.prices?.output),
    }
  })
  return (
    <Modal
      isOpen
      onClose={onClose}
      closeOnEscape
      title={override ? `Your prices for ${draft.name}` : draft.saved ? `Edit ${draft.name}` : 'Add custom prices'}
    >
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault()
          const optional = (value: string) => (value.trim() === '' ? null : Number(value))
          onSave({
            id: draft.id,
            name: name.trim(),
            prices: {
              input: Number(fields.input),
              output: Number(fields.output),
              cacheRead: optional(fields.cacheRead),
              cacheWrite: optional(fields.cacheWrite),
            },
          })
        }}
      >
        {!override && (
          <label className="block space-y-1 text-sm text-secondary">
            <span className="block">Name</span>
            <input
              className="ficus-field block w-full px-2 py-1 text-sm"
              value={name}
              onChange={(event) => setName(event.target.value)}
              placeholder="Any model or provider"
              maxLength={100}
              pattern=".*\S.*"
              required
            />
          </label>
        )}
        <fieldset className="space-y-2">
          <legend className="text-sm text-secondary">USD per million tokens</legend>
          <div className="grid grid-cols-2 gap-3">
            {FIELDS.map((field) => (
              <label key={field.key} className="space-y-1 text-xs text-secondary">
                <span className="block">{field.label}</span>
                <input
                  className="ficus-field block w-full px-2 py-1 text-sm"
                  type="number"
                  inputMode="decimal"
                  min="0"
                  max="1000000"
                  step="any"
                  required={!field.optional}
                  placeholder={field.optional ? 'Same as input' : undefined}
                  value={fields[field.key]}
                  onChange={(event) => setFields((current) => ({ ...current, [field.key]: event.target.value }))}
                />
              </label>
            ))}
          </div>
        </fieldset>
        <p className="text-xs text-muted">
          An empty cache price costs the same as input; 0 means free. These prices are flat: no long-prompt or one-hour
          cache rates. They are saved in this browser and never change recorded costs.
        </p>
        <div className="flex flex-wrap justify-end gap-2">
          {draft.saved && (
            <button
              type="button"
              className={`ficus-button ${override ? 'ficus-button-ghost' : 'ficus-button-danger'} mr-auto px-3 py-1.5 text-sm`}
              onClick={() => onRemove(draft.id)}
            >
              {override ? 'Use catalog prices' : 'Delete'}
            </button>
          )}
          <button type="button" className="ficus-button ficus-button-secondary px-3 py-1.5 text-sm" onClick={onClose}>
            Cancel
          </button>
          <button className="ficus-button ficus-button-primary px-3 py-1.5 text-sm">Save prices</button>
        </div>
      </form>
    </Modal>
  )
}
