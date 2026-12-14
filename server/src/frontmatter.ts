import { parse as parseYaml } from 'yaml'

/**
 * Splits a markdown file into its YAML frontmatter and its body: an opening `---` line at the very
 * start, a closing `---` line. No opening line: no data, the whole text is the body.
 */
export function frontmatter(text: string): { data: Record<string, unknown>; content: string } {
  const src = text.replace(/^\uFEFF/, '')
  const open = /^---[ \t]*\r?\n/.exec(src)
  if (!open) return { data: {}, content: src }
  const rest = src.slice(open[0].length)
  const close = /^---[ \t]*(?:\r?\n|$)/m.exec(rest)
  const yaml = close ? rest.slice(0, close.index) : rest
  const content = close ? rest.slice(close.index + close[0].length) : ''
  const data: unknown = yaml.trim() ? parseYaml(yaml) : {}
  if (data === null || data === undefined) return { data: {}, content }
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error('frontmatter is not a mapping')
  return { data: data as Record<string, unknown>, content }
}
