import { describe, expect, it } from 'vitest'

import { outlineHeadings } from './atlas-labels'
import { parseMarkdown } from './note-markdown'

describe('Atlas markdown heading anchors', () => {
  it('strips trailing Docusaurus {#anchor} from preview headings and outline', () => {
    const source = '## Hosted rooms {#hosted-rooms-across-local-profile-owners}\n\nText.\n\n### Plain heading\n'
    const blocks = parseMarkdown(source)
    const headings = blocks.filter(block => block.kind === 'heading')
    expect(headings).toEqual([
      { kind: 'heading', level: 2, text: 'Hosted rooms' },
      { kind: 'heading', level: 3, text: 'Plain heading' }
    ])
    expect(outlineHeadings(source)).toEqual([
      { level: 2, text: 'Hosted rooms' },
      { level: 3, text: 'Plain heading' }
    ])
    // Source markdown stays untouched; only the rendered heading text is cleaned.
    expect(source).toContain('{#hosted-rooms-across-local-profile-owners}')
  })

  it('keeps a literal {#...} that is not at the end of the heading', () => {
    const blocks = parseMarkdown('## Anchor {#a} in the middle\n')
    expect(blocks[0]).toEqual({ kind: 'heading', level: 2, text: 'Anchor {#a} in the middle' })
  })
})
