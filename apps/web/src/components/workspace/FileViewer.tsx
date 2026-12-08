/**
 * FileViewer Component
 *
 * Read-only file viewer with syntax highlighting and image support.
 */

import { useState } from 'react'
import type { CSSProperties } from 'react'
import { useQuery } from '@tanstack/react-query'
import clsx from 'clsx'
import { isSandboxProvisioningFailure } from '@ficus/client-core'
import { WORKSPACE_FILE_NO_WRAP_STORAGE_KEY } from '@ficus/shared/browser-keys'
import type { FileContent } from '../../api/workspace'
import { Prism as SyntaxHighlighter, createElement } from 'react-syntax-highlighter'
import type { SyntaxHighlighterProps } from 'react-syntax-highlighter'
import { syntaxTheme } from '../../theme/syntax'
import { authFetch } from '../../api/client'
import { DownloadIcon, WrapLinesIcon } from '../icons'
import { WorkspaceImageViewer } from '../SquadWorkspaceImageViewer'
import { DocumentSkeleton, SkeletonBlock, SkeletonLine } from '../loading/Skeleton'
import { CopyPathButton } from './CopyPathButton'
import type { WorkspaceSource } from './workspaceSource'
import { SandboxStartingNotice } from './SandboxStartingNotice'

// Image file extensions
const IMAGE_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.svg', '.ico', '.bmp'])

export interface FileViewerProps {
  source: WorkspaceSource
  filePath: string
}

// Map file extensions to Prism language names
const extensionToLanguage: Record<string, string> = {
  // JavaScript / TypeScript
  js: 'javascript',
  jsx: 'jsx',
  ts: 'typescript',
  tsx: 'tsx',
  mjs: 'javascript',
  cjs: 'javascript',

  // Web
  html: 'html',
  htm: 'html',
  css: 'css',
  scss: 'scss',
  sass: 'sass',
  less: 'less',

  // Data
  json: 'json',
  yaml: 'yaml',
  yml: 'yaml',
  xml: 'xml',
  toml: 'toml',

  // Shell
  sh: 'bash',
  bash: 'bash',
  zsh: 'bash',
  fish: 'bash',

  // Python
  py: 'python',
  pyx: 'python',
  pyw: 'python',

  // Go
  go: 'go',

  // Rust
  rs: 'rust',

  // Ruby
  rb: 'ruby',
  erb: 'erb',

  // PHP
  php: 'php',

  // Java / Kotlin
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',

  // C / C++
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  hpp: 'cpp',
  cc: 'cpp',
  cxx: 'cpp',

  // C#
  cs: 'csharp',

  // SQL
  sql: 'sql',

  // Markdown
  md: 'markdown',
  mdx: 'markdown',

  // Docker
  dockerfile: 'docker',

  // Config files
  env: 'bash',
  gitignore: 'gitignore',
  dockerignore: 'gitignore',

  // Other
  txt: 'text',
  log: 'text',
}

function isImageFile(filePath: string): boolean {
  const ext = '.' + (filePath.split('.').pop()?.toLowerCase() || '')
  return IMAGE_EXTENSIONS.has(ext)
}

function getLanguage(filePath: string): string {
  const fileName = filePath.split('/').pop() || ''
  const lowerFileName = fileName.toLowerCase()

  // Handle special file names
  if (lowerFileName === 'dockerfile') return 'docker'
  if (lowerFileName === 'makefile') return 'makefile'
  if (lowerFileName === '.gitignore' || lowerFileName === '.dockerignore') return 'gitignore'
  if (lowerFileName === '.env' || lowerFileName.startsWith('.env.')) return 'bash'

  // Get extension
  const ext = fileName.split('.').pop()?.toLowerCase() || ''
  return extensionToLanguage[ext] || 'text'
}

/** Long lines wrap unless the user turned wrapping off; storage only remembers the opt-out. */
function readWrapLines(): boolean {
  try {
    return window.localStorage.getItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY) !== '1'
  } catch {
    return true
  }
}

function writeWrapLines(wrap: boolean): void {
  try {
    if (wrap) window.localStorage.removeItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY)
    else window.localStorage.setItem(WORKSPACE_FILE_NO_WRAP_STORAGE_KEY, '1')
  } catch {
    // Storage can be unavailable (private or locked-down browsers); the choice just isn't remembered.
  }
}

type HighlighterRenderer = NonNullable<SyntaxHighlighterProps['renderer']>
type HighlighterNode = Parameters<HighlighterRenderer>[0]['rows'][number]

/** Classes kept on wrapped rows so the token `display: inline` override below skips them. */
const WRAPPED_LINE_CLASS = 'file-viewer-line'
const WRAPPED_LINE_TEXT_CLASS = 'file-viewer-line-text'

const wrappedLineStyle: CSSProperties = { display: 'flex', alignItems: 'baseline' }
const wrappedLineTextStyle: CSSProperties = {
  flex: '1 1 0%',
  minWidth: 0,
  // The theme's code style pins `white-space: pre`, which beats the highlighter's own wrapLongLines.
  whiteSpace: 'pre-wrap',
  overflowWrap: 'anywhere',
}

/**
 * Renders each line as a flex row: the line number in a fixed gutter, then the line's text in one
 * box that wraps. The highlighter's own wrapped rows put every token in the flex row as its own
 * item, so a long line would wrap token by token, or (with the inline override) under the gutter.
 */
const renderWrappedRows: HighlighterRenderer = ({ rows, stylesheet, useInlineStyles }) =>
  rows.map((row, index) => {
    const children = row.children ?? []
    const number = children[0]?.properties?.className?.includes('linenumber') ? children[0] : undefined
    const text: HighlighterNode = {
      type: 'element',
      tagName: 'span',
      properties: { className: [WRAPPED_LINE_TEXT_CLASS], style: wrappedLineTextStyle },
      children: number ? children.slice(1) : children,
    }
    const node: HighlighterNode = {
      ...row,
      properties: {
        ...row.properties,
        className: [...(row.properties?.className ?? []), WRAPPED_LINE_CLASS],
        style: { ...row.properties?.style, ...wrappedLineStyle },
      },
      children: number ? [number, text] : [text],
    }
    return createElement({ node, stylesheet, useInlineStyles, key: `code-line-${index}` })
  })

function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} bytes`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}

export function FileViewer({ source, filePath }: FileViewerProps) {
  const [wrapLines, setWrapLines] = useState(readWrapLines)
  const toggleWrapLines = () => {
    const next = !wrapLines
    setWrapLines(next)
    writeWrapLines(next)
  }
  const queryOpts = source.fileQuery(filePath)
  const {
    data: file,
    isLoading,
    isError,
    error,
    failureReason,
  } = useQuery<FileContent>({
    queryKey: queryOpts.queryKey as any,
    queryFn: queryOpts.queryFn as any,
    staleTime: 10000, // Cache for 10 seconds
  })

  // Read from the sandbox: while Core cannot provision it, the read keeps retrying for minutes.
  if (isLoading && isSandboxProvisioningFailure(failureReason)) {
    return (
      <SandboxStartingNotice
        subject="This file"
        className="flex h-full flex-col items-center justify-center gap-2 p-4 text-center"
      />
    )
  }

  if (isLoading) {
    return (
      <div className="flex h-full flex-col">
        <div className="flex items-center justify-between border-b border-th-border px-3 py-2">
          <span className="truncate font-mono text-sm text-secondary">{filePath}</span>
          <div className="flex shrink-0 items-center gap-3">
            <SkeletonLine className="w-10" />
            <SkeletonBlock className="h-6 w-6" />
          </div>
        </div>
        <DocumentSkeleton label="Loading file" className="flex-1" />
      </div>
    )
  }

  if (isError) {
    return (
      <div className="h-full flex items-center justify-center text-[rgb(var(--syntax-error-fg))]">
        Failed to load file: {error instanceof Error ? error.message : 'Unknown error'}
      </div>
    )
  }

  if (!file) {
    return <div className="h-full flex items-center justify-center text-muted">File not found</div>
  }

  // Handle errors from the API (e.g., file too large)
  if (file.error) {
    return (
      <div className="h-full flex flex-col">
        <FileHeader path={filePath} size={file.size} source={source} />
        <div className="flex-1 flex items-center justify-center text-muted">{file.error}</div>
      </div>
    )
  }

  // Handle image files
  if (isImageFile(filePath)) {
    return (
      <div className="h-full flex flex-col">
        <FileHeader path={filePath} size={file.size} source={source} />
        <div className="flex-1 overflow-auto flex items-center justify-center p-4 bg-[rgb(var(--syntax-image-bg))]">
          <WorkspaceImageViewer downloadUrl={source.downloadUrl(filePath)} alt={filePath.split('/').pop()} />
        </div>
      </div>
    )
  }

  // Handle other binary files
  if (file.binary) {
    return (
      <div className="h-full flex flex-col">
        <FileHeader path={filePath} size={file.size} source={source} />
        <div className="flex-1 flex items-center justify-center text-muted">Binary file — cannot display</div>
      </div>
    )
  }

  const language = getLanguage(filePath)

  // Calculate line number width based on total lines
  const lineCount = file.content.split('\n').length
  const lineNumberDigits = String(lineCount).length

  return (
    <div className="h-full flex flex-col">
      <FileHeader
        path={filePath}
        size={file.size}
        language={language}
        source={source}
        wrapLines={wrapLines}
        onToggleWrapLines={toggleWrapLines}
      />
      <div className="flex-1 overflow-auto min-w-0 [&_code_span:not(.linenumber):not(.file-viewer-line):not(.file-viewer-line-text)]:inline!">
        <SyntaxHighlighter
          language={language}
          style={syntaxTheme}
          showLineNumbers
          wrapLongLines={wrapLines}
          renderer={wrapLines ? renderWrappedRows : undefined}
          customStyle={{
            margin: 0,
            borderRadius: 0,
            minHeight: '100%',
            fontSize: '13px',
            lineHeight: '1.5',
          }}
          lineNumberStyle={{
            minWidth: `${lineNumberDigits}ch`,
            width: `${lineNumberDigits}ch`,
            paddingRight: '1.5em',
            userSelect: 'none',
            opacity: 0.5,
            textAlign: 'right',
            fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace',
            fontVariantNumeric: 'tabular-nums',
            boxSizing: 'content-box',
            // In a wrapped row the number is a flex item: keep the gutter width on every line.
            flexShrink: 0,
          }}
        >
          {file.content}
        </SyntaxHighlighter>
      </div>
    </div>
  )
}

function FileHeader({
  path,
  size,
  language,
  source,
  wrapLines,
  onToggleWrapLines,
}: {
  path: string
  size: number
  language?: string
  source: WorkspaceSource
  /** Shown with a toggle only for text files, where wrapping applies. */
  wrapLines?: boolean
  onToggleWrapLines?: () => void
}) {
  const handleDownload = () => {
    const downloadUrl = source.downloadUrl(path)
    const fileName = path.split('/').pop() || 'download'

    authFetch(downloadUrl)
      .then((response) => {
        if (!response.ok) throw new Error(`Download failed: ${response.status}`)
        return response.blob()
      })
      .then((blob) => {
        const url = window.URL.createObjectURL(blob)
        const a = document.createElement('a')
        a.href = url
        a.download = fileName
        document.body.appendChild(a)
        a.click()
        window.URL.revokeObjectURL(url)
        document.body.removeChild(a)
      })
      .catch((err) => console.error('Download failed:', err))
  }

  return (
    <div className="flex items-center justify-between px-3 py-2 border-b border-th-border">
      <span className="text-sm font-mono text-secondary truncate" title={path}>
        {path}
      </span>
      <div className="flex items-center gap-3 text-xs text-muted shrink-0">
        {language && language !== 'text' && <span className="bg-surface-hover px-2 py-0.5 rounded">{language}</span>}
        <span>{formatSize(size)}</span>
        {source.agentPath && <CopyPathButton path={source.agentPath(path)} label="Copy path" />}
        {wrapLines !== undefined && onToggleWrapLines && (
          <button
            type="button"
            onClick={onToggleWrapLines}
            aria-label="Wrap long lines"
            aria-pressed={wrapLines}
            title={wrapLines ? 'Wrap long lines: on' : 'Wrap long lines: off'}
            className={clsx(
              'ficus-button ficus-button-ghost p-1 rounded transition-colors',
              wrapLines && 'text-accent-light'
            )}
          >
            <WrapLinesIcon className="w-4 h-4" />
          </button>
        )}
        <button
          onClick={handleDownload}
          className="ficus-button ficus-button-ghost p-1 rounded transition-colors"
          title="Download file"
        >
          <DownloadIcon className="w-4 h-4" />
        </button>
      </div>
    </div>
  )
}
