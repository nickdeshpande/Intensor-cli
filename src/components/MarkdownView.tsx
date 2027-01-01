import { useMemo } from 'react';
import { marked } from 'marked';
import DOMPurify from 'dompurify';

interface MarkdownViewProps {
  content: string;
}

marked.setOptions({
  breaks: true,
  gfm: true,
});

/**
 * Renders untrusted Markdown safely via marked + strict DOMPurify sanitization.
 * Blocks scripts, event handlers, iframes, and non-http(s)/mailto links.
 */
export function MarkdownView({ content }: MarkdownViewProps) {
  const sanitizedHtml = useMemo(() => {
    const rawHtml = marked.parse(content, { async: false }) as string;
    return DOMPurify.sanitize(rawHtml, {
      FORBID_TAGS: ['script', 'style', 'iframe', 'object', 'embed', 'form', 'input', 'textarea', 'button'],
      FORBID_ATTR: ['onerror', 'onload', 'onclick', 'onmouseover', 'style'],
      ALLOWED_URI_REGEXP: /^(?:https?|mailto):/i,
    });
  }, [content]);

  return <div className="intensor-prose" dangerouslySetInnerHTML={{ __html: sanitizedHtml }} />;
}
