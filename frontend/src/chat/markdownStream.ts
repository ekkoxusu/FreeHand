/**
 * Render-only Markdown stabilization for streaming text. The source Item.text is never modified.
 */

export interface MarkdownFence {
  char: "`" | "~";
  len: number;
}

export function openFenceOf(text: string): MarkdownFence | null {
  const lines = text.split("\n");
  let fence: MarkdownFence | null = null;
  for (const line of lines) {
    const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (match && match[1][0] === fence.char && match[1].length >= fence.len && !match[2].trim()) {
        fence = null;
      }
    } else if (match) {
      fence = { char: match[1][0] as "`" | "~", len: match[1].length };
    }
  }
  return fence;
}

/** Closes an unclosed fenced block so a partial ``` never flips between inline and fenced rendering. */
export function stabilizeStreamingMarkdown(text: string): string {
  const fence = openFenceOf(text);
  if (!fence) return text;
  const closing = fence.char.repeat(fence.len);
  return text.endsWith("\n") ? `${text}${closing}` : `${text}\n${closing}`;
}

/**
 * Splits at the last blank line outside fenced blocks so completed blocks keep their React subtree
 * while only the trailing block is re-parsed on each frame.
 */
export function splitStableMarkdown(text: string): { stable: string; tail: string } {
  const lines = text.split("\n");
  let fence: MarkdownFence | null = null;
  let lastSplit = -1;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const match = /^(`{3,}|~{3,})(.*)$/.exec(line);
    if (fence) {
      if (match && match[1][0] === fence.char && match[1].length >= fence.len && !match[2].trim()) {
        fence = null;
      }
    } else if (match) {
      fence = { char: match[1][0] as "`" | "~", len: match[1].length };
    } else if (!line.trim() && i < lines.length - 1) {
      lastSplit = i;
    }
  }
  if (fence || lastSplit < 0) return { stable: "", tail: text };
  return {
    stable: `${lines.slice(0, lastSplit).join("\n")}\n\n`,
    tail: lines.slice(lastSplit + 1).join("\n"),
  };
}
