import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { DevicesSection } from '../../src/components/settings/DevicesSection'
import '../../src/index.css'

if (location.search === '?dark') document.documentElement.classList.add('dark')
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={new QueryClient()}>
    <div className="bg-page text-primary fixed inset-0 overflow-auto">
      <div className="max-w-2xl mx-auto p-4">
        <DevicesSection />
      </div>
    </div>
  </QueryClientProvider>
)
