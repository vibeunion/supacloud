import { createHash } from "node:crypto";

export interface DocumentChunk {
  index: number;
  content: string;
  contentHash: string;
}

const CJK_CHAR_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;
const LATIN_WORD_RE = /[a-z0-9_]/;

export function computeContentHash(content: string): string {
  return createHash("sha256").update(content).digest("hex");
}

/**
 * TypeScript mirror of `supacloud_search.cjk_bigram_tokenize`: emits overlapping
 * 2-char CJK bigrams + single CJK characters alongside lowercased ASCII words.
 */
export function tokenizeCjkBigrams(input: string): string {
  if (!input || !input.trim()) return "";
  const lower = input.toLowerCase();
  const chars = Array.from(lower);
  const tokens: string[] = [];
  let latinBuf = "";

  for (let i = 0; i < chars.length; i += 1) {
    const ch = chars[i]!;
    if (CJK_CHAR_RE.test(ch)) {
      if (latinBuf) {
        tokens.push(latinBuf);
        latinBuf = "";
      }
      tokens.push(ch);
      if (i + 1 < chars.length && CJK_CHAR_RE.test(chars[i + 1]!)) {
        tokens.push(ch + chars[i + 1]!);
      }
    } else if (LATIN_WORD_RE.test(ch)) {
      latinBuf += ch;
    } else if (latinBuf) {
      tokens.push(latinBuf);
      latinBuf = "";
    }
  }
  if (latinBuf) {
    tokens.push(latinBuf);
  }
  return tokens.join(" ");
}

function findPreferredBreak(text: string, start: number, maxEnd: number): number {
  if (maxEnd >= text.length) return text.length;
  const minBreak = start + Math.floor((maxEnd - start) * 0.5);
  const windowText = text.slice(minBreak, maxEnd);
  const boundaryMatch = windowText.match(/[\s\S]*([\n。！？；.!?\s])/);
  if (boundaryMatch && boundaryMatch.index !== undefined) {
    const matchStr = boundaryMatch[0];
    const lastSep = matchStr.length;
    if (minBreak + lastSep > start) {
      return minBreak + lastSep;
    }
  }
  return maxEnd;
}

export function chunkDocumentText(
  text: string,
  options: { chunkSize?: number; chunkOverlap?: number } = {},
): DocumentChunk[] {
  const normalized = text.replace(/\r\n/g, "\n").trim();
  if (!normalized) return [];

  const chunkSize = Math.max(100, Math.min(8_000, Math.floor(options.chunkSize ?? 800)));
  const chunkOverlap = Math.max(0, Math.min(Math.floor(chunkSize / 2), Math.floor(options.chunkOverlap ?? 120)));

  if (normalized.length <= chunkSize) {
    return [
      {
        index: 0,
        content: normalized,
        contentHash: computeContentHash(normalized),
      },
    ];
  }

  const chunks: DocumentChunk[] = [];
  let cursor = 0;
  let index = 0;

  while (cursor < normalized.length) {
    const targetEnd = Math.min(normalized.length, cursor + chunkSize);
    const actualEnd = findPreferredBreak(normalized, cursor, targetEnd);
    const slice = normalized.slice(cursor, actualEnd).trim();
    if (slice.length > 0) {
      chunks.push({
        index,
        content: slice,
        contentHash: computeContentHash(slice),
      });
      index += 1;
    }
    if (actualEnd >= normalized.length) break;
    const nextCursor = Math.max(cursor + 1, actualEnd - chunkOverlap);
    cursor = nextCursor;
  }

  return chunks;
}
