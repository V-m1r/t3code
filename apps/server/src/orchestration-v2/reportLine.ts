import { graphemePrefix } from "@t3tools/shared/graphemes";

const REPORT_LINE_MAX_LENGTH = 200;
const FENCE = /^\s*(?:```|~~~)/;

/** The first line of a reply that reads as a sentence, without its Markdown, for a one-line preview. */
export function reportLine(markdown: string): string {
  let fenced = false;
  for (const line of markdown.split("\n")) {
    if (FENCE.test(line)) {
      fenced = !fenced;
      continue;
    }
    if (fenced) continue;
    const text = line
      .replace(/^\s*(?:#{1,6}\s+|>\s?|[-*+]\s+|\d+[.)]\s+)*/, "")
      .replace(/!\[[^\]]*\]\([^)]*\)/g, "")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/(\*\*|__|~~|`)/g, "")
      .replace(/(^|\W)[*_](\S(?:.*?\S)?)[*_](?=\W|$)/g, "$1$2")
      .trim();
    // A table row, a rule or an image alone says nothing on its own.
    if (/[\p{L}\p{N}]/u.test(text) && !text.startsWith("|")) {
      return graphemePrefix(text, REPORT_LINE_MAX_LENGTH);
    }
  }
  return "";
}
