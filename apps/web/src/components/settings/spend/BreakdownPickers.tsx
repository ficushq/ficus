import { SPEND_DIMENSIONS, type SpendDimension } from '@ficus/shared'
import { SelectionPopup } from '../../ThemedPopup'
import { DIMENSION_LABELS } from './spendUi'

const NONE = 'none'
const dimensionOptions = SPEND_DIMENSIONS.map((dimension) => ({ value: dimension, label: DIMENSION_LABELS[dimension] }))

function DimensionPicker<T extends string>({
  label,
  value,
  options,
  onChange,
}: {
  label: string
  value: T
  options: readonly { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <SelectionPopup
      label={label}
      value={value}
      options={options}
      onChange={onChange}
      className="ficus-field px-2 py-1 text-sm"
    >
      {options.find((option) => option.value === value)?.label ?? value}
    </SelectionPopup>
  )
}

/** What a breakdown is grouped by, and the optional second dimension that splits it. */
export function BreakdownPickers({
  by,
  by2,
  onByChange,
  onBy2Change,
}: {
  by: SpendDimension
  by2?: SpendDimension
  onByChange: (dimension: SpendDimension) => void
  onBy2Change?: (dimension: SpendDimension | undefined) => void
}) {
  return (
    <>
      <DimensionPicker label="Group by" value={by} options={dimensionOptions} onChange={onByChange} />
      <span className="text-xs text-muted">then</span>
      <DimensionPicker
        label="Then by"
        value={by2 ?? NONE}
        options={[{ value: NONE, label: 'Nothing' }, ...dimensionOptions.filter((option) => option.value !== by)]}
        onChange={(value) => onBy2Change?.(value === NONE ? undefined : (value as SpendDimension))}
      />
    </>
  )
}
