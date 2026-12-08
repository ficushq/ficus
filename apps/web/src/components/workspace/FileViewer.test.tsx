import { expect, test } from 'bun:test'
import { QueryClientProvider } from '@tanstack/react-query'
import { WORKSPACE_FILE_NO_WRAP_STORAGE_KEY } from '@ficus/shared/browser-keys'
import type { FileContent } from '../../api/workspace'
import { createAppQueryClient } from '../../lib/appQueryClient'
import { acquireDomHarness } from '../../test/domHarness'
import { FileViewer } from './FileViewer'
import type { WorkspaceSource } from './workspaceSource'

const LONG_LINE = `# Notes\n\n${'A long markdown line that should wrap instead of scrolling sideways. '.repeat(8)}\nlast line`

function sourceOf(file: FileContent): WorkspaceSource {
  return {
    id: 'squad:squad-1',
    treeQuery: (path) => ({ queryKey: ['test-tree', path], queryFn: async () => ({ name: '', type: 'directory' }) }),
    treeQueryPrefix: ['test-tree'],
    fileQuery: (path) => ({ queryKey: ['test-file', path], queryFn: async () => file }),
    downloadUrl: (path) => `/download/${path}`,
    upload: async () => ({}) as never,
    canWrite: false,
    directoryDownload: true,
    emptyTitle: 'Empty',
    description: 'Workspace',
    loadingLabel: 'Loading files',
  }
}

const textFile = (content = LONG_LINE): FileContent => ({
  path: 'docs/notes.md',
  content,
  size: content.length,
  binary: false,
})

async function mount(file: FileContent, storedNoWrap?: string) {
  const dom = await acquireDomHarness({ url: 'http://localhost/' })
  if (storedNoWrap !== undefined) dom.window.localStorage.setItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY, storedNoWrap)
  const cache = createAppQueryClient()
  const root = dom.createRoot()
  const document = dom.window.document
  await dom.act(async () =>
    root.root.render(
      <QueryClientProvider client={cache}>
        <FileViewer source={sourceOf(file)} filePath={file.path} />
      </QueryClientProvider>
    )
  )
  const loaded = () => !!document.querySelector('pre') || (document.body.textContent ?? '').includes('Binary file')
  for (let attempt = 0; attempt < 100 && !loaded(); attempt++)
    await dom.act(async () => new Promise((resolve) => setTimeout(resolve, 20)))
  const toggle = () => document.querySelector<HTMLButtonElement>('button[aria-label="Wrap long lines"]')
  const rows = () => [...document.querySelectorAll<HTMLElement>('code .file-viewer-line')]
  const click = async (button: HTMLButtonElement) => dom.act(async () => button.click())
  const stored = () => dom.window.localStorage.getItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY)
  const cleanup = async () => {
    await cache.cancelQueries()
    cache.clear()
    await dom.cleanup()
  }
  return { document, toggle, rows, click, stored, cleanup }
}

test('long lines wrap by default, each line number heading its own row', async () => {
  const viewer = await mount(textFile())
  try {
    const toggle = viewer.toggle()
    expect(toggle).not.toBeNull()
    expect(toggle?.getAttribute('aria-pressed')).toBe('true')
    expect(toggle?.title).toBe('Wrap long lines: on')
    // The toggle sits in the header, right before the download button.
    expect(toggle?.nextElementSibling?.getAttribute('title')).toBe('Download file')

    const rows = viewer.rows()
    expect(rows).toHaveLength(4)
    rows.forEach((row, index) => {
      expect(row.style.display).toBe('flex')
      expect(row.style.alignItems).toBe('baseline')
      // Exactly two boxes per row: the gutter number, then the line's text, which is the part that wraps.
      const [number, text] = [...row.children] as HTMLElement[]
      expect(row.children).toHaveLength(2)
      expect(number.classList.contains('linenumber')).toBe(true)
      expect(number.textContent).toBe(String(index + 1))
      expect(number.style.flexShrink).toBe('0')
      expect(number.style.width).toBe('1ch')
      expect(text.classList.contains('file-viewer-line-text')).toBe(true)
      expect(text.style.whiteSpace).toBe('pre-wrap')
      expect(text.style.overflowWrap).toBe('anywhere')
      expect(text.style.minWidth).toBe('0')
    })
    expect(rows[2]?.children[1]?.textContent).toContain('A long markdown line that should wrap')
    expect(rows[3]?.children[1]?.textContent).toBe('last line')
    expect(viewer.stored()).toBeNull()
  } finally {
    await viewer.cleanup()
  }
})

test('the toggle switches to unwrapped lines and remembers the choice', async () => {
  const viewer = await mount(textFile())
  try {
    await viewer.click(viewer.toggle()!)
    expect(viewer.toggle()?.getAttribute('aria-pressed')).toBe('false')
    expect(viewer.toggle()?.title).toBe('Wrap long lines: off')
    // Unwrapped is the original layout: no row boxes, inline numbers in a `white-space: pre` block.
    expect(viewer.rows()).toHaveLength(0)
    expect(viewer.document.querySelectorAll('code .linenumber')).toHaveLength(4)
    expect(viewer.document.querySelector<HTMLElement>('code')?.style.whiteSpace).toBe('pre')
    expect(viewer.stored()).toBe('1')

    await viewer.click(viewer.toggle()!)
    expect(viewer.toggle()?.getAttribute('aria-pressed')).toBe('true')
    expect(viewer.rows()).toHaveLength(4)
    expect(viewer.stored()).toBeNull()
  } finally {
    await viewer.cleanup()
  }
})

test('a stored opt-out opens files unwrapped', async () => {
  const viewer = await mount(textFile(), '1')
  try {
    expect(viewer.toggle()?.getAttribute('aria-pressed')).toBe('false')
    expect(viewer.rows()).toHaveLength(0)
  } finally {
    await viewer.cleanup()
  }
})

test('binary files have no wrap toggle', async () => {
  const viewer = await mount({ path: 'bin/tool', content: '', size: 2048, binary: true })
  try {
    expect(viewer.document.body.textContent).toContain('Binary file')
    expect(viewer.toggle()).toBeNull()
    expect(viewer.document.querySelector('button[title="Download file"]')).not.toBeNull()
  } finally {
    await viewer.cleanup()
  }
})
