import { createHash } from "node:crypto";
import type { Project } from "../db";
import { projectRepository } from "../repositories/project.repository";
import { sanitizeStorageTarget } from "./document-render.service";
import { egressProxyService, EgressPolicyError } from "./egress-proxy.service";
import { runImageTransform } from "./image-transform.service";
import { StorageService } from "./storage.service";
import { AppError, NotFoundError, ValidationError } from "../utils/errors";

export interface ExtractedContentResult {
  url: string;
  title: string | null;
  description: string | null;
  canonical_url: string | null;
  og_image: string | null;
  markdown: string;
  word_count: number;
  char_count: number;
  fetched_at: string;
}

export interface RenderOgCardInput {
  title: string;
  subtitle?: string;
  badge?: string;
  footer?: string;
  theme?: "dark" | "light" | "gradient";
  accent_color?: string;
  width?: number;
  height?: number;
  format?: "svg" | "png" | "webp";
  save_to_storage?: { bucket: string; path: string };
  response_mode?: "binary" | "json";
}

export interface RenderOgCardResult {
  project_ref: string;
  format: "svg" | "png" | "webp";
  content_type: string;
  width: number;
  height: number;
  size_bytes: number;
  sha256: string;
  storage?: { bucket: string; path: string; uploaded: boolean };
  body: Uint8Array;
}

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&#(\d+);/g, (_m, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    });
}

function escapeXmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function sanitizeColor(value: string | undefined, fallback: string): string {
  if (!value) return fallback;
  const trimmed = value.trim();
  if (/^#[0-9a-fA-F]{3,8}$/.test(trimmed)) return trimmed;
  return fallback;
}

function resolveRelativeUrl(href: string, baseUrl: string): string {
  const trimmed = href.trim();
  if (!trimmed || trimmed.startsWith("#") || /^(javascript|data|vbscript):/i.test(trimmed)) {
    return trimmed;
  }
  try {
    return new URL(trimmed, baseUrl).toString();
  } catch {
    return trimmed;
  }
}

function readMetaContent(html: string, attrName: string, attrValue: string): string | null {
  const escaped = attrValue.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patternA = new RegExp(
    `<meta\\b[^>]*${attrName}=["']${escaped}["'][^>]*content=["']([^"']*)["'][^>]*>`,
    "i",
  );
  const patternB = new RegExp(
    `<meta\\b[^>]*content=["']([^"']*)["'][^>]*${attrName}=["']${escaped}["'][^>]*>`,
    "i",
  );
  const match = patternA.exec(html) ?? patternB.exec(html);
  return match?.[1] ? decodeHtmlEntities(match[1].trim()) : null;
}

export function extractHtmlContent(
  html: string,
  sourceUrl: string,
  options: { maxChars?: number; includeLinks?: boolean } = {},
): Omit<ExtractedContentResult, "fetched_at"> {
  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitle = titleMatch?.[1] ? decodeHtmlEntities(titleMatch[1].replace(/\s+/g, " ").trim()) : null;
  const ogTitle = readMetaContent(html, "property", "og:title");
  const description =
    readMetaContent(html, "name", "description")
    ?? readMetaContent(html, "property", "og:description");
  const ogImageRaw = readMetaContent(html, "property", "og:image");
  const canonicalMatch = /<link\b[^>]*rel=["']canonical["'][^>]*href=["']([^"']*)["'][^>]*>/i.exec(html);

  const includeLinks = options.includeLinks !== false;

  let bodyHtml = html;
  const mainMatch = /<(?:main|article)\b[^>]*>([\s\S]*?)<\/(?:main|article)>/i.exec(html);
  if (mainMatch?.[1]) {
    bodyHtml = mainMatch[1];
  } else {
    const bodyMatch = /<body\b[^>]*>([\s\S]*?)<\/body>/i.exec(html);
    if (bodyMatch?.[1]) bodyHtml = bodyMatch[1];
  }

  let text = bodyHtml
    .replace(/<(script|style|noscript|iframe|nav|footer|aside|svg)\b[^>]*>[\s\S]*?<\/\1>/gi, "")
    .replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) =>
      `\n\`\`\`\n${decodeHtmlEntities(inner.replace(/<[^>]+>/g, "")).trim()}\n\`\`\`\n`,
    )
    .replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) =>
      `\`${decodeHtmlEntities(inner.replace(/<[^>]+>/g, "").trim())}\``,
    )
    .replace(/<a\b[^>]*href=["']([^"']*)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
      const cleanLabel = decodeHtmlEntities(label.replace(/<[^>]+>/g, "").replace(/\s+/g, " ").trim());
      if (!cleanLabel) return "";
      if (!includeLinks) return cleanLabel;
      const resolved = resolveRelativeUrl(href, sourceUrl);
      if (/^(javascript|data):/i.test(resolved)) return cleanLabel;
      return `[${cleanLabel}](${resolved})`;
    })
    .replace(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi, "\n# $1\n")
    .replace(/<h2\b[^>]*>([\s\S]*?)<\/h2>/gi, "\n## $1\n")
    .replace(/<h3\b[^>]*>([\s\S]*?)<\/h3>/gi, "\n### $1\n")
    .replace(/<h[4-6]\b[^>]*>([\s\S]*?)<\/h[4-6]>/gi, "\n#### $1\n")
    .replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, "\n> $1\n")
    .replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, "\n- $1\n")
    .replace(/<hr\b[^>]*\/?>/gi, "\n---\n")
    .replace(/<br\b[^>]*\/?>/gi, "\n")
    .replace(/<(?:p|div|section|tr)\b[^>]*>/gi, "\n")
    .replace(/<[^>]+>/g, " ");

  text = decodeHtmlEntities(text)
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  const maxChars = Math.max(100, Math.min(200_000, Math.trunc(options.maxChars ?? 50_000)));
  if (text.length > maxChars) {
    text = `${text.slice(0, maxChars).trimEnd()}\n...`;
  }

  const words = text ? text.split(/\s+/).filter(Boolean).length : 0;

  return {
    url: sourceUrl,
    title: ogTitle ?? rawTitle,
    description,
    canonical_url: canonicalMatch?.[1] ? resolveRelativeUrl(canonicalMatch[1], sourceUrl) : null,
    og_image: ogImageRaw ? resolveRelativeUrl(ogImageRaw, sourceUrl) : null,
    markdown: text,
    word_count: words,
    char_count: text.length,
  };
}

function wrapOgTextLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const words = text.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  const lines: string[] = [];
  let current = "";
  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word.length > maxCharsPerLine ? `${word.slice(0, maxCharsPerLine - 1)}…` : word;
      if (lines.length >= maxLines) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  return lines.slice(0, maxLines);
}

export function renderOgCardSvg(input: RenderOgCardInput): { svg: string; width: number; height: number } {
  const title = input.title?.trim();
  if (!title) {
    throw new ValidationError("OG card requires non-empty title");
  }
  const width = Math.max(200, Math.min(2400, Math.trunc(input.width ?? 1200)));
  const height = Math.max(200, Math.min(2400, Math.trunc(input.height ?? 630)));
  const theme = input.theme ?? "dark";
  const accent = sanitizeColor(input.accent_color, "#10b981");

  const bgPrimary = theme === "light" ? "#f8fafc" : "#090d16";
  const bgSecondary = theme === "light" ? "#e2e8f0" : "#111827";
  const textPrimary = theme === "light" ? "#0f172a" : "#f8fafc";
  const textMuted = theme === "light" ? "#475569" : "#94a3b8";

  const titleLines = wrapOgTextLines(title, Math.floor((width - 140) / 34), 3);
  const subtitleLines = input.subtitle ? wrapOgTextLines(input.subtitle, Math.floor((width - 140) / 16), 2) : [];

  const titleStartY = input.badge ? 230 : 185;
  const titleSvg = titleLines
    .map(
      (line, idx) =>
        `<text x="72" y="${titleStartY + idx * 72}" fill="${textPrimary}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="58" font-weight="700">${escapeXmlText(line)}</text>`,
    )
    .join("");

  const subtitleStartY = titleStartY + titleLines.length * 72 + 28;
  const subtitleSvg = subtitleLines
    .map(
      (line, idx) =>
        `<text x="72" y="${subtitleStartY + idx * 40}" fill="${textMuted}" font-family="ui-sans-serif, system-ui, -apple-system, sans-serif" font-size="28" font-weight="400">${escapeXmlText(line)}</text>`,
    )
    .join("");

  const badgeSvg = input.badge
    ? `<rect x="72" y="76" width="${Math.min(480, Math.max(120, input.badge.length * 14 + 44))}" height="44" rx="22" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="1.5"/>`
      + `<text x="94" y="105" fill="${accent}" font-family="ui-sans-serif, system-ui, sans-serif" font-size="20" font-weight="600">${escapeXmlText(input.badge)}</text>`
    : "";

  const footerSvg = input.footer
    ? `<text x="72" y="${height - 56}" fill="${textMuted}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="22">${escapeXmlText(input.footer)}</text>`
    : "";

  const bgDef = theme === "gradient"
    ? `<defs><linearGradient id="bg" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${bgPrimary}"/><stop offset="100%" stop-color="#1e293b"/></linearGradient></defs><rect width="${width}" height="${height}" fill="url(#bg)"/>`
    : `<rect width="${width}" height="${height}" fill="${bgPrimary}"/><rect x="32" y="32" width="${width - 64}" height="${height - 64}" rx="28" fill="${bgSecondary}" fill-opacity="0.55" stroke="${accent}" stroke-opacity="0.22" stroke-width="2"/>`;

  const svg =
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">`
    + bgDef
    + `<circle cx="${width - 110}" cy="110" r="140" fill="${accent}" fill-opacity="0.12"/>`
    + badgeSvg
    + titleSvg
    + subtitleSvg
    + footerSvg
    + "</svg>";

  return { svg, width, height };
}

export interface ContentExtractDependencies {
  findProject?: (ref: string) => Promise<Project | null>;
  egressFetch?: (projectRef: string, url: string, init: RequestInit) => Promise<Response>;
  rasterizeSvg?: (svgBytes: Uint8Array, format: "png" | "webp", width: number, height: number) => Promise<Uint8Array>;
  uploadToStorage?: (projectRef: string, bucket: string, path: string, data: Uint8Array, contentType: string) => Promise<boolean>;
}

export class ContentExtractService {
  private readonly deps: ContentExtractDependencies;

  constructor(deps: ContentExtractDependencies = {}) {
    this.deps = deps;
  }

  private async getProjectOrThrow(projectRef: string): Promise<Project> {
    const project = this.deps.findProject
      ? await this.deps.findProject(projectRef)
      : await projectRepository.findByRef(projectRef);
    if (!project) throw new NotFoundError("Project", projectRef);
    return project;
  }

  async extractUrlToMarkdown(
    projectRef: string,
    input: { url: string; max_chars?: number; include_links?: boolean },
  ): Promise<ExtractedContentResult> {
    await this.getProjectOrThrow(projectRef);
    const url = input.url?.trim();
    if (!url) throw new ValidationError("Content extraction requires url");

    let response: Response;
    try {
      const init: RequestInit = {
        method: "GET",
        headers: { accept: "text/html, text/markdown, text/plain;q=0.9" },
      };
      response = this.deps.egressFetch
        ? await this.deps.egressFetch(projectRef, url, init)
        : await egressProxyService.fetch(projectRef, "content_extract", url, init, {
            timeoutMs: 10_000,
          });
    } catch (error: unknown) {
      if (error instanceof EgressPolicyError) {
        throw new AppError(error.message, error.statusCode, error.code);
      }
      throw error;
    }

    if (!response.ok) {
      throw new AppError(
        `Content target returned HTTP ${response.status}`,
        502,
        "CONTENT_FETCH_FAILED",
      );
    }

    const contentType = (response.headers.get("content-type") ?? "").toLowerCase();
    const rawText = await response.text();

    if (contentType.includes("text/markdown") || contentType.includes("text/plain")) {
      const maxChars = Math.max(100, Math.min(200_000, Math.trunc(input.max_chars ?? 50_000)));
      const markdown = rawText.length > maxChars ? `${rawText.slice(0, maxChars).trimEnd()}\n...` : rawText;
      const words = markdown ? markdown.split(/\s+/).filter(Boolean).length : 0;
      return {
        url,
        title: null,
        description: null,
        canonical_url: null,
        og_image: null,
        markdown,
        word_count: words,
        char_count: markdown.length,
        fetched_at: new Date().toISOString(),
      };
    }

    const extracted = extractHtmlContent(rawText, url, {
      maxChars: input.max_chars,
      includeLinks: input.include_links,
    });
    return {
      ...extracted,
      fetched_at: new Date().toISOString(),
    };
  }

  async renderOgCard(projectRef: string, input: RenderOgCardInput): Promise<RenderOgCardResult> {
    await this.getProjectOrThrow(projectRef);
    const { svg, width, height } = renderOgCardSvg(input);
    const requestedFormat = input.format ?? "svg";
    let body: Uint8Array = new TextEncoder().encode(svg);
    let contentType = "image/svg+xml; charset=utf-8";

    if (requestedFormat === "png" || requestedFormat === "webp") {
      if (this.deps.rasterizeSvg) {
        body = await this.deps.rasterizeSvg(body, requestedFormat, width, height);
      } else {
        const res = await runImageTransform(
          { format: requestedFormat, width, height },
          { bytes: new Uint8Array(body).buffer, contentType: "image/svg+xml" },
        ).catch(() => null);
        if (!res || !res.ok) {
          throw new AppError(
            `Rasterizing SVG to ${requestedFormat} requires image-service runtime`,
            503,
            "OG_RASTERIZER_UNAVAILABLE",
          );
        }
        body = new Uint8Array(await res.arrayBuffer());
      }
      contentType = requestedFormat === "png" ? "image/png" : "image/webp";
    }

    const sha256 = createHash("sha256").update(body).digest("hex");
    let storage: RenderOgCardResult["storage"];
    if (input.save_to_storage) {
      const target = sanitizeStorageTarget(input.save_to_storage.bucket, input.save_to_storage.path);
      const ok = this.deps.uploadToStorage
        ? await this.deps.uploadToStorage(projectRef, target.bucket, target.path, body, contentType)
        : await StorageService.uploadFile(projectRef, target.bucket, target.path, Buffer.from(body), contentType);
      if (!ok) {
        throw new AppError("Failed to upload OG card to storage", 502, "STORAGE_UPLOAD_FAILED");
      }
      storage = { bucket: target.bucket, path: target.path, uploaded: true };
    }

    return {
      project_ref: projectRef,
      format: requestedFormat,
      content_type: contentType,
      width,
      height,
      size_bytes: body.byteLength,
      sha256,
      ...(storage ? { storage } : {}),
      body,
    };
  }
}

export const contentExtractService = new ContentExtractService();

export const contentExtractInternals = {
  extractHtmlContent,
  renderOgCardSvg,
  resolveRelativeUrl,
};
