// Synthetic data only: the workspace file viewer showing a markdown file with long lines, a long
// unbroken URL and a short line, from a made-up source that never contacts a backend.
// &dark for the dark appearance; &nowrap starts with wrapping turned off (the stored opt-out).
import { createRoot } from 'react-dom/client'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { WORKSPACE_FILE_NO_WRAP_STORAGE_KEY } from '@ficus/shared/browser-keys'
import type { FileContent } from '../../src/api/workspace'
import { FileViewer } from '../../src/components/workspace/FileViewer'
import type { WorkspaceSource } from '../../src/components/workspace/workspaceSource'
import '../../src/index.css'
import { applyResolvedTheme } from '../../src/theme/apply'
import { FICUS_THEME } from '../../src/theme/registry'

const params = new URLSearchParams(location.search)
applyResolvedTheme(document.documentElement, FICUS_THEME, params.has('dark') ? 'dark' : 'light')
if (params.has('nowrap')) localStorage.setItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY, '1')
else localStorage.removeItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY)

const content = [
  '# Squad notes',
  '',
  'This paragraph is one long line in the source file, the way markdown is usually written, so the viewer has to wrap it to keep every word readable without scrolling sideways across the whole document.',
  '',
  '- A list item that is also long enough to wrap at a normal desktop width, with `inline code` and **bold** in it.',
  '- short item',
  '',
  'See https://example.com/a/really/long/link/without/any/spaces/that/still/has/to/wrap/somewhere/in/the/viewer/index.html',
  '',
  ...Array.from({ length: 6 }, (_, index) => `Line ${index + 10} keeps the gutter two digits wide.`),
].join('\n')

const file: FileContent = { path: 'docs/notes.md', content, size: content.length, binary: false }
const source: WorkspaceSource = {
  id: 'squad:synthetic',
  treeQuery: (path) => ({ queryKey: ['fixture-tree', path], queryFn: async () => ({ name: '', type: 'directory' }) }),
  treeQueryPrefix: ['fixture-tree'],
  fileQuery: (path) => ({ queryKey: ['fixture-file', path], queryFn: async () => file }),
  downloadUrl: (path) => `/download/${path}`,
  upload: async () => ({}) as never,
  canWrite: false,
  directoryDownload: true,
  emptyTitle: 'Empty',
  description: 'Workspace',
  loadingLabel: 'Loading files',
}

const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
createRoot(document.getElementById('root')!).render(
  <QueryClientProvider client={client}>
    <main id="shot" className="h-screen bg-page text-primary">
      <div className="h-full border border-th-border bg-surface">
        <FileViewer source={source} filePath={file.path} />
      </div>
    </main>
  </QueryClientProvider>
)
