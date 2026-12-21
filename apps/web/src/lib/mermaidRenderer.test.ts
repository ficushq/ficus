import { expect, spyOn, test } from 'bun:test'
import { acquireDomHarness } from '../test/domHarness'
import { mermaidConfig } from './mermaidConfig'

// Real Mermaid resolves config here; drawing needs a browser layout engine, which the test DOM lacks.
test('diagram directives cannot relax strict mode, enable HTML labels or loosen sanitizing', async () => {
  const harness = await acquireDomHarness({ url: 'https://ficus.test' })
  try {
    const { default: mermaid } = await import('mermaid')
    mermaid.initialize(mermaidConfig(true))
    const unsafe = {
      securityLevel: 'loose',
      htmlLabels: true,
      html: { labels: true },
      flowchart: { htmlLabels: true },
      dompurifyConfig: { ADD_TAGS: ['script'] },
      themeCSS: '.node { background: url(https://example.com/track) }',
      secure: [],
    }
    const directive = `%%{init: ${JSON.stringify(unsafe)}}%%\nflowchart TD\n  A --> B`
    const frontMatter = `---\nconfig: ${JSON.stringify(unsafe)}\n---\nsequenceDiagram\n  A->>B: hi`
    for (const source of [directive, frontMatter]) {
      // `prepare` resolves the config the diagram would be drawn with, directives included.
      const { config, warnings } = await mermaid.prepare(source)
      const resolved: Record<string, unknown> = config
      expect(config.securityLevel).toBe('strict')
      expect(config.theme).toBe('dark')
      // No HTML labels plugin is registered, so its `html` section does not exist at all.
      expect(resolved).not.toHaveProperty('html')
      expect(resolved).not.toHaveProperty('htmlLabels')
      expect(config.flowchart).not.toHaveProperty('htmlLabels')
      expect(resolved).not.toHaveProperty('dompurifyConfig')
      expect(resolved).not.toHaveProperty('themeCSS')
      expect(config.secure).toEqual(mermaidConfig(true).secure)
      // Each key is refused by the secure list itself, not only because Mermaid 13 removed it.
      const refused = warnings.filter((w) => w.code === 'CONFIG_SECURE_KEY').map((w) => w.path)
      expect(refused).toEqual(
        expect.arrayContaining(['securityLevel', 'htmlLabels', 'html', 'dompurifyConfig', 'themeCSS', 'secure'])
      )
    }
  } finally {
    await harness.cleanup()
  }
}, 20_000)

test('returns the sanitized SVG and rejects when DOMPurify returns no fragment', async () => {
  const harness = await acquireDomHarness({ url: 'https://ficus.test' })
  try {
    const { default: mermaid } = await import('mermaid')
    const { default: DOMPurify } = await import('dompurify')
    const { renderMermaid } = await import('./mermaidRenderer')
    const source = 'flowchart TD\n  A --> B'
    // Happy DOM lacks Mermaid's layout and does not parse SVG like a browser.
    const fragment = document.createDocumentFragment()
    const diagram = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
    diagram.style.maxWidth = '400px'
    fragment.append(diagram)
    // Permit a null fragment in the test even with older DOMPurify types.
    const fragmentSanitizer: {
      sanitize(svg: string, config: { RETURN_DOM_FRAGMENT: true }): DocumentFragment | null
    } = DOMPurify
    const render = spyOn(mermaid, 'render').mockResolvedValue({ diagramType: 'flowchart', svg: '<svg></svg>' })
    const sanitize = spyOn(fragmentSanitizer, 'sanitize').mockReturnValueOnce(fragment).mockReturnValueOnce(null)
    try {
      const svg = await renderMermaid(source, false)
      expect(svg).toStartWith('<svg ')
      expect(svg).toContain('min-width: 300px')
      await expect(renderMermaid(source, false)).rejects.toThrow('Mermaid did not produce an SVG diagram')
    } finally {
      sanitize.mockRestore()
      render.mockRestore()
    }
  } finally {
    await harness.cleanup()
  }
})

test('invalid source rejects, so the Markdown block keeps its source', async () => {
  const harness = await acquireDomHarness({ url: 'https://ficus.test' })
  try {
    const { renderMermaid } = await import('./mermaidRenderer')
    await expect(renderMermaid('flowchart TD\n  A -->', false)).rejects.toMatchObject({
      name: 'MermaidError',
      code: 'SYNTAX',
    })
    expect(document.body.querySelector('[id^="ficus-mermaid"], [id^="dficus-mermaid"]')).toBeNull()
  } finally {
    await harness.cleanup()
  }
}, 20_000)
