import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { StreamRingSection } from '../../src/components/settings/StreamRingSection'
import '../../src/index.css'

if (location.search === '?dark') document.documentElement.classList.add('dark')
const display = {
  id: '362d5b55-cd4e-4c43-946b-a5a8f32af4ad',
  name: 'Xteink X4 Classic',
  platform: 'paper',
  createdAt: '2026-01-01',
  lastUsedAt: null,
  revokedAt: null,
}
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <div className="bg-page text-primary fixed inset-0 overflow-auto">
      <div className="max-w-2xl mx-auto p-4">
        <StreamRingSection devices={[display]} />
      </div>
    </div>
  </QueryClientProvider>
)
