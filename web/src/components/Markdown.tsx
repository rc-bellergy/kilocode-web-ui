import DOMPurify from "dompurify"
import { marked } from "marked"
import { useMemo } from "react"

marked.setOptions({ async: false, gfm: true, breaks: true })

// Restrict DOMPurify beyond defaults: block phishing forms/inputs, style
// injection, and external image/media loads (defense in depth alongside CSP).
const SANITIZE_CONFIG = {
  FORBID_TAGS: [
    "form",
    "input",
    "button",
    "textarea",
    "select",
    "option",
    "fieldset",
    "style",
    "img",
    "picture",
    "source",
    "svg",
    "math",
    "iframe",
    "object",
    "embed",
    "audio",
    "video",
  ],
  FORBID_ATTR: ["style", "formaction", "action", "srcdoc", "ping"],
}

export function renderMarkdown(text: string): string {
  return DOMPurify.sanitize(marked.parse(text) as string, SANITIZE_CONFIG)
}

export default function Markdown({ text }: { text: string }) {
  const html = useMemo(() => renderMarkdown(text), [text])
  return <div className="md" dangerouslySetInnerHTML={{ __html: html }} />
}
