import { fromMarkdown } from 'mdast-util-from-markdown';
import { toString } from 'mdast-util-to-string';

// Keep paragraph/list boundaries and link labels without reading Markdown URLs.
export function speechSegments(markdown: string): string[] {
  const lines: string[] = [];
  function visit(nodes: ReturnType<typeof fromMarkdown>['children']) {
    for (const node of nodes) {
      if (
        node.type === 'paragraph' ||
        node.type === 'heading' ||
        node.type === 'code'
      ) {
        lines.push(toString(node, { includeHtml: false }));
      } else if ('children' in node) {
        visit(node.children);
      }
    }
  }
  visit(fromMarkdown(markdown).children);

  const segments: string[] = [];
  for (const line of lines) {
    // Bound synchronous WASM inference even for long text without punctuation.
    const words =
      line.match(/[^\s。！？.!?，,；;]+|[。！？.!?，,；;]+|\s+/gu) ?? [];
    let phrase = '';
    const flush = () => {
      if (/[\p{L}\p{N}]/u.test(phrase)) segments.push(phrase.trim());
      phrase = '';
    };
    for (const word of words) {
      if (phrase.length + word.length > 120) flush();
      for (const char of word) {
        if (phrase.length + char.length > 120) flush();
        phrase += char;
      }
      if (/[。！？.!?]/u.test(word) && phrase.length >= 18) flush();
    }
    flush();
  }
  return segments;
}
