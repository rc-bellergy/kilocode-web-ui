import DOMPurify from "dompurify"
import { marked } from "marked"
import { useMemo } from "react"

marked.setOptions({ async: false, gfm: true, breaks: true })

export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text) as string)
}

export default function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text])
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
}
