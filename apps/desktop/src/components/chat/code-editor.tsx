import { type ComponentProps, lazy, Suspense } from 'react'

/**
 * CodeMirror is heavy (editor core, language packs) and only matters when an
 * editor is actually visible. Keep the public API synchronous while loading
 * the implementation chunk on demand.
 */
const LazyCodeEditor = lazy(() =>
  import('./code-editor-impl').then(module => ({ default: module.CodeEditor }))
)

export type { CodeEditorApi } from './code-editor-impl'

type CodeEditorProps = ComponentProps<typeof LazyCodeEditor>

export function CodeEditor(props: CodeEditorProps) {
  return (
    <Suspense fallback={<div className={props.className} style={{ minHeight: 96 }} />}>
      <LazyCodeEditor {...props} />
    </Suspense>
  )
}
