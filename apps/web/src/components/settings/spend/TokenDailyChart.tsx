import type { SpendSeriesPoint } from '@ficus/shared'
import { graphColor } from '../../../theme/graph'
import { useThemeColors } from '../../../theme/useThemeColors'
import { daysInRange, formatTokens, TOKEN_KINDS, totalTokens } from './spendUi'

const HEIGHT = 120
/** Share of each day's slot the bar fills, leaving a gap between days. */
const BAR_FILL = 0.8

/** Tokens per UTC day as stacked bars, one color for each kind of token. */
export function TokenDailyChart({ series, from, to }: { series: SpendSeriesPoint[]; from: string; to: string }) {
  const colors = useThemeColors()
  const byDay = new Map(series.map((point) => [point.day, point]))
  const days = daysInRange(from, to)
  if (days.length === 0) return null
  const max = Math.max(0, ...series.map(totalTokens))
  const sums = TOKEN_KINDS.map(
    (kind) =>
      `${formatTokens(series.reduce((sum, point) => sum + point[kind.key], 0))} ${kind.label.toLocaleLowerCase('en-US')}`
  )
  const width = 100 / days.length
  return (
    <figure className="min-w-0 space-y-1">
      <svg
        role="img"
        aria-label={`Daily tokens, ${days.length} days, ${max > 0 ? sums.join(', ') : 'no tokens'}`}
        viewBox={`0 0 100 ${HEIGHT}`}
        preserveAspectRatio="none"
        className="h-32 w-full"
      >
        {days.map((day, index) => {
          const point = byDay.get(day)
          let stacked = 0
          return (
            <g key={day} data-day={day}>
              <title>
                {`${day}: ${TOKEN_KINDS.map((kind) => `${formatTokens(point?.[kind.key] ?? 0)} ${kind.label.toLocaleLowerCase('en-US')}`).join(', ')}`}
              </title>
              {point &&
                TOKEN_KINDS.map((kind) => {
                  const tokens = point[kind.key]
                  stacked += tokens
                  return tokens > 0 ? (
                    <rect
                      key={kind.key}
                      data-kind={kind.key}
                      x={index * width}
                      y={(1 - stacked / max) * HEIGHT}
                      width={width * BAR_FILL}
                      height={(tokens / max) * HEIGHT}
                      fill={graphColor(colors, kind.chartColor)}
                    />
                  ) : null
                })}
            </g>
          )
        })}
      </svg>
      <figcaption className="space-y-1 text-xs text-muted">
        <div className="flex flex-wrap justify-between gap-x-3">
          <span>{days[0]}</span>
          <span>{max > 0 ? `Peak ${formatTokens(max)} a day` : 'No tokens in this period'}</span>
          <span>{days[days.length - 1]}</span>
        </div>
        <ul className="flex flex-wrap gap-x-4 gap-y-1" aria-label="Chart colors">
          {TOKEN_KINDS.map((kind) => (
            <li key={kind.key} className="inline-flex items-center gap-1.5 whitespace-nowrap">
              <svg aria-hidden="true" viewBox="0 0 10 10" className="h-2.5 w-2.5 shrink-0">
                <rect width="10" height="10" rx="2" fill={graphColor(colors, kind.chartColor)} />
              </svg>
              {kind.label}
            </li>
          ))}
        </ul>
      </figcaption>
    </figure>
  )
}
