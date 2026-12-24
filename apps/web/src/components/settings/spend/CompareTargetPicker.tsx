import type { ReactNode } from 'react'
import { Picker, usePopover, type PickerOption } from '../../popover'

/** Picks a model from the whole catalog and the saved prices, by typing part of its name or provider. */
export function CompareTargetPicker({
  label,
  value,
  options,
  onChange,
  disabled,
  className,
  children,
}: {
  label: string
  value: string
  options: readonly PickerOption<string>[]
  onChange: (value: string) => void
  disabled?: boolean
  className: string
  children: ReactNode
}) {
  const popover = usePopover({ kind: 'dialog' })
  return (
    <>
      <button
        {...popover.triggerProps}
        type="button"
        aria-label={label}
        disabled={disabled}
        className={className}
        onClick={popover.toggle}
      >
        {children}
      </button>
      <Picker
        {...popover.popoverProps}
        label={label}
        value={value}
        options={options}
        onChange={onChange}
        // The catalog lists well over a thousand models.
        search={{ label: 'Search models', placeholder: 'Search models', empty: 'No models match', limit: 40 }}
        width={340}
        maxHeight={400}
        align="start"
        mobileKeyboardViewport
      />
    </>
  )
}
