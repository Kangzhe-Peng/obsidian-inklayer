import type { Bounds, InkDocument } from "./document";

export const LINK_STICKER_MIN_WIDTH = 40;
export const LINK_STICKER_MIN_HEIGHT = 24;
export const LINK_STICKER_DEFAULT_WIDTH = 184;
export const LINK_STICKER_DEFAULT_HEIGHT = 68;
export const LINK_STICKER_ANCHOR_PREFIX = "mathink-link-";

export interface MarkdownLinkTargetV1 {
  path: string;
  label: string;
  subpath?: string;
}

export interface LinkStickerV1 {
  id: string;
  target: MarkdownLinkTargetV1;
  x: number;
  y: number;
  width: number;
  height: number;
  sourceObjectIds?: string[];
}

export function linkStickerBounds(sticker: LinkStickerV1): Bounds {
  return {
    minX: sticker.x,
    minY: sticker.y,
    maxX: sticker.x + sticker.width,
    maxY: sticker.y + sticker.height,
  };
}

export function linkStickerHitByPoint(
  sticker: LinkStickerV1,
  x: number,
  y: number,
  padding = 0,
): boolean {
  const bounds = linkStickerBounds(sticker);
  return (
    x >= bounds.minX - padding &&
    x <= bounds.maxX + padding &&
    y >= bounds.minY - padding &&
    y <= bounds.maxY + padding
  );
}

export function linkStickerAnchor(id: string): string {
  const normalized = id
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `^${LINK_STICKER_ANCHOR_PREFIX}${normalized || "link"}`;
}

export function linkStickerIdFromSubpath(value: unknown): string | null {
  if (typeof value === "string") {
    const normalized = value.trim().replace(/^#/, "").replace(/^\^/, "");
    if (!normalized.startsWith(LINK_STICKER_ANCHOR_PREFIX)) return null;
    const id = normalized.slice(LINK_STICKER_ANCHOR_PREFIX.length);
    return /^[a-z0-9][a-z0-9-]{0,127}$/i.test(id) ? id : null;
  }
  // Obsidian versions differ: some expose the ephemeral block subpath as a
  // string, while others wrap it in a small `{ type, id }` record.
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  for (const key of ["subpath", "id", "blockId"]) {
    const candidate = record[key];
    const parsed = linkStickerIdFromSubpath(candidate);
    if (parsed) return parsed;
  }
  return null;
}

/** Normalize a Vault path the same way Obsidian link paths are represented. */
export function normalizeVaultLinkPath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\/+/, "");
}

/** Remove the optional Markdown suffix used by Obsidian wiki links. */
export function vaultWikiLinkPath(path: string): string {
  return normalizeVaultLinkPath(path).replace(/\.md$/i, "");
}

/** Update persisted sticker destinations after Obsidian renames a Markdown file. */
export function rewriteLinkStickerTargetPaths(
  doc: Pick<InkDocument, "linkStickers">,
  oldPath: string,
  newPath: string,
): number {
  const oldNormalized = normalizeVaultLinkPath(oldPath);
  const newNormalized = normalizeVaultLinkPath(newPath);
  if (!oldNormalized || oldNormalized === newNormalized) return 0;
  let changed = 0;
  for (const sticker of doc.linkStickers ?? []) {
    if (normalizeVaultLinkPath(sticker.target.path) !== oldNormalized) continue;
    sticker.target.path = newNormalized;
    changed += 1;
  }
  return changed;
}

/**
 * Rewrite the file portion of inklayer backlink wikilinks in ordinary Markdown.
 * The sticker anchor and display alias are intentionally preserved byte-for-byte.
 */
export function rewriteLinkStickerBacklinks(
  markdown: string,
  oldInkPath: string,
  newInkPath: string,
): string {
  const oldPrefix = `[[${vaultWikiLinkPath(oldInkPath)}#^${LINK_STICKER_ANCHOR_PREFIX}`;
  const newPrefix = `[[${vaultWikiLinkPath(newInkPath)}#^${LINK_STICKER_ANCHOR_PREFIX}`;
  if (oldPrefix === newPrefix || !markdown.includes(oldPrefix)) return markdown;
  return markdown.split(oldPrefix).join(newPrefix);
}
function wikiAlias(value: string): string {
  return value
    .replace(/[\r\n]+/g, " ")
    .replace(/\|/g, "¦")
    .replace(/\]/g, "）")
    .trim();
}

export function formatLinkStickerBacklink(
  inkFilePath: string,
  sticker: Pick<LinkStickerV1, "id" | "target">,
  pageNumber: number,
): string {
  const linkPath = vaultWikiLinkPath(inkFilePath);
  const page = Number.isFinite(pageNumber) && pageNumber > 0 ? Math.floor(pageNumber) : 1;
  const alias = wikiAlias(`${sticker.target.label} ↔ handwriting · p.${page}`);
  return `[[${linkPath}#${linkStickerAnchor(sticker.id)}|${alias}]]`;
}
