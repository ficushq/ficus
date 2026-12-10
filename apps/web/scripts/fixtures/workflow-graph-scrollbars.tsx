// Isolated synthetic state only: the workflow editor's diagram as the settings editor dialog shows it,
// and the read-only fill preview in a box the check resizes.
import { createRoot } from 'react-dom/client'
import { useEffect, useState } from 'react'
import { MemoryRouter } from 'react-router'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import { createBlankWorkflow, type WorkflowSource } from '@ficus/shared'
import { Modal } from '../../src/components/Modal'
import { WorkflowGraph } from '../../src/components/WorkflowGraph'
import { WorkflowEditor } from '../../src/components/squads/WorkflowEditor'
import { PermissionsProvider } from '../../src/hooks/usePermissions'
import '../../src/index.css'
import { applyResolvedTheme } from '../../src/theme/apply'
import { FICUS_THEME } from '../../src/theme/registry'

declare global {
  interface Window {
    /** Resizes the read-only preview's box, in CSS pixels (fractions allowed). */
    setPreviewBox: (width: number, height: number) => void
  }
}

const params = new URLSearchParams(location.search)
applyResolvedTheme(document.documentElement, FICUS_THEME, params.has('dark') ? 'dark' : 'light')
const definition = createBlankWorkflow()
definition.name = 'Solo Coding'

function EditorDialog() {
  const [source, setSource] = useState<WorkflowSource>({ kind: 'inline', definition })
  const [positions, setPositions] = useState<Record<string, { x: number; y: number }>>()
  // The settings editor dialog (WorkflowsSection's WorkflowModal) around the real editor.
  return (
    <Modal
      isOpen
      onClose={() => {}}
      title="Edit Solo Coding"
      size="editor"
      mobileFullscreen
      footer={
        <div className="flex justify-end gap-3">
          <button className="ficus-button ficus-button-secondary rounded-md px-3 py-2 text-sm">Cancel</button>
          <button className="ficus-button ficus-button-primary rounded-md px-3 py-2 text-sm">Save workflow</button>
        </div>
      }
    >
      <div className="flex min-w-0 shrink-0 flex-col gap-3 lg:min-h-0 lg:flex-1">
        <p className="text-sm text-muted">
          Describe what you want to change, or brainstorm with the assistant. Save when you’re ready.
        </p>
        <WorkflowEditor
          definitionOnly
          nameInHeader
          graphPositions={positions}
          onGraphPositionsChange={setPositions}
          presetId="solo-coding"
          preset={{ id: 'solo-coding', description: 'One engineer implements and delivers.' }}
          value={source}
          onChange={(next) => {
            if (next?.kind === 'inline') setSource(next)
          }}
        />
      </div>
    </Modal>
  )
}

function Preview() {
  const [box, setBox] = useState({ width: 900, height: 600 })
  useEffect(() => {
    window.setPreviewBox = (width, height) => setBox({ width, height })
  }, [])
  return (
    <div className="flex flex-col p-4" style={{ width: box.width, height: box.height }}>
      <WorkflowGraph definition={definition} fill />
    </div>
  )
}

const cache = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } })
createRoot(document.getElementById('root')!).render(
  <MemoryRouter>
    <QueryClientProvider client={cache}>
      <PermissionsProvider
        usePermissions={() => ({
          permissions: ['*'],
          identity: { type: 'user', userId: 'synthetic-editor' },
          // The assistant column needs a live chat backend; the graph's layout chain is the same without it.
          can: (permission: string) => permission !== 'chat:send',
          isLoading: false,
          isError: false,
        })}
      >
        {params.has('preview') ? <Preview /> : <EditorDialog />}
      </PermissionsProvider>
    </QueryClientProvider>
  </MemoryRouter>
)
