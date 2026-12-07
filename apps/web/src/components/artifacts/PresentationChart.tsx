import { useMemo } from 'react'
import { VegaEmbed, type VegaEmbedProps } from 'react-vega'
import { loader as createVegaLoader, type Loader } from 'vega'
import { chartThemeConfig } from '../../theme/chart'
import { useThemeColors } from '../../theme/useThemeColors'

export default function PresentationChart({
  spec,
  onError,
}: {
  spec: Record<string, unknown>
  onError: (message: string) => void
}) {
  const colors = useThemeColors()
  const config = useMemo(() => chartThemeConfig(spec, colors), [spec, colors])

  return (
    <VegaEmbed
      spec={spec as VegaEmbedProps['spec']}
      options={{ actions: false, renderer: 'canvas', loader: blockingVegaLoader, config }}
      onError={(error) => onError(error instanceof Error ? error.message : 'The chart spec could not be rendered.')}
      className="w-full"
    />
  )
}

const baseVegaLoader = createVegaLoader()
const blockingVegaLoader: Loader = {
  ...baseVegaLoader,
  load(uri, options) {
    if (isBlockedUri(uri)) return Promise.reject(new Error('External chart resources are blocked.'))
    return baseVegaLoader.load(uri, options)
  },
  sanitize(uri, options) {
    if (isBlockedUri(uri)) return Promise.reject(new Error('External chart links are blocked.'))
    return baseVegaLoader.sanitize(uri, options)
  },
  http(uri) {
    return Promise.reject(new Error(`External chart resource blocked: ${uri}`))
  },
}

function isBlockedUri(uri: string) {
  return !uri.startsWith('data:')
}
