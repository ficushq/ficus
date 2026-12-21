import type { MermaidConfig } from 'mermaid'

/**
 * Mermaid's own protected keys, restated so this list does not depend on Mermaid's defaults.
 * Mermaid 13 always protects these and merges `secure` with them, so the list can only grow.
 */
const MERMAID_DEFAULT_SECURE_KEYS = [
  'secure',
  'securityLevel',
  'startOnLoad',
  'maxTextSize',
  'suppressErrorRendering',
  'maxEdges',
]

/**
 * Keys that could draw HTML labels, relax sanitizing or pull remote CSS. Mermaid 13 removed
 * `htmlLabels`, `themeCSS` and `dompurifyConfig` and draws labels as SVG text unless the separate
 * html-labels plugin is registered, which Ficus does not do. They stay locked anyway, together with
 * `html`, the key that plugin reads, so registering it later cannot let diagram source turn it on.
 */
const UNSAFE_DIRECTIVE_KEYS = ['htmlLabels', 'html', 'dompurifyConfig', 'themeCSS']

/**
 * Diagram source comes from agents and external systems, so it is untrusted. Strict mode encodes
 * tags in labels and disables click handlers, and `secure` keeps `%%{init: ...}%%` directives and
 * front matter from changing any of the keys above.
 */
export function mermaidConfig(dark: boolean): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: 'strict',
    suppressErrorRendering: true,
    theme: dark ? 'dark' : 'default',
    darkMode: dark,
    secure: [...MERMAID_DEFAULT_SECURE_KEYS, ...UNSAFE_DIRECTIVE_KEYS],
  }
}
