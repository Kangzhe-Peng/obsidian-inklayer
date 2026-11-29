/**
 * Command pattern for undo/redo (§5.3). Each user edit is a {@link Command} that
 * knows how to `apply()` and `invert()` itself against an {@link InkDocument} —
 * delta-based, so undo memory is O(change), never full-document snapshots.
 *
 * Pure: no DOM, no Obsidian.
 */

import {
  type CanvasImage,
  type InkDocument,
  type Stroke,
  POINT_STRIDE,
  primaryRegion,
} from "./document";
import type { LinkStickerV1 } from "./link-sticker";

export interface Command {
  /** Human-readable label (for menus / debugging). */
  readonly label: string;
  apply(doc: InkDocument): void;
  invert(doc: InkDocument): void;
}

/** Append a freshly-drawn stroke. */
export class AddStroke implements Command {
  readonly label = "Add stroke";
  constructor(private readonly stroke: Stroke) {}

  apply(doc: InkDocument): void {
    primaryRegion(doc).strokes.push(this.stroke);
  }

  invert(doc: InkDocument): void {
    const region = primaryRegion(doc);
    const index = region.strokes.findIndex((s) => s.id === this.stroke.id);
    if (index >= 0) region.strokes.splice(index, 1);
  }
}

/** Append a freshly imported image. */
export class AddImage implements Command {
  readonly label = "Add image";
  constructor(private readonly image: CanvasImage) {}

  apply(doc: InkDocument): void {
    (doc.images ??= []).push(cloneImage(this.image));
  }

  invert(doc: InkDocument): void {
    const images = doc.images ?? [];
    const index = images.findIndex((image) => image.id === this.image.id);
    if (index >= 0) images.splice(index, 1);
  }
}

/** Append a bidirectional-link sticker. */
export class AddLinkSticker implements Command {
  readonly label = "Add link sticker";
  constructor(private readonly sticker: LinkStickerV1) {}

  apply(doc: InkDocument): void {
    (doc.linkStickers ??= []).push(cloneLinkSticker(this.sticker));
  }

  invert(doc: InkDocument): void {
    const stickers = doc.linkStickers ?? [];
    const index = stickers.findIndex((sticker) => sticker.id === this.sticker.id);
    if (index >= 0) stickers.splice(index, 1);
  }
}

/** Remove a set of strokes by id (eraser, delete-selection), restoring position on undo. */
export class RemoveStrokes implements Command {
  readonly label: string;
  private removed: Array<{ index: number; stroke: Stroke }> = [];

  constructor(
    private readonly ids: ReadonlySet<string>,
    label = "Erase",
  ) {
    this.label = label;
  }

  apply(doc: InkDocument): void {
    const region = primaryRegion(doc);
    this.removed = [];
    // Walk high->low so splicing doesn't shift not-yet-visited indices.
    for (let i = region.strokes.length - 1; i >= 0; i--) {
      const stroke = region.strokes[i];
      if (this.ids.has(stroke.id)) {
        this.removed.push({ index: i, stroke });
        region.strokes.splice(i, 1);
      }
    }
  }

  invert(doc: InkDocument): void {
    const region = primaryRegion(doc);
    // `removed` is in descending index order; restore ascending so each
    // insertion lands at its original index.
    for (let k = this.removed.length - 1; k >= 0; k--) {
      const { index, stroke } = this.removed[k];
      region.strokes.splice(index, 0, stroke);
    }
  }
}

/** Translate a set of strokes by (dx, dy) in world space. */
export class MoveStrokes implements Command {
  readonly label = "Move";
  constructor(
    private readonly ids: ReadonlySet<string>,
    private readonly dx: number,
    private readonly dy: number,
  ) {}

  apply(doc: InkDocument): void {
    this.shift(doc, this.dx, this.dy);
  }

  invert(doc: InkDocument): void {
    this.shift(doc, -this.dx, -this.dy);
  }

  private shift(doc: InkDocument, dx: number, dy: number): void {
    for (const stroke of primaryRegion(doc).strokes) {
      if (!this.ids.has(stroke.id)) continue;
      for (let i = 0; i < stroke.pts.length; i += POINT_STRIDE) {
        stroke.pts[i] += dx;
        stroke.pts[i + 1] += dy;
      }
    }
  }
}

/** Translate selected strokes and images as one undoable operation. */
export class MoveCanvasObjects implements Command {
  readonly label = "Move";
  constructor(
    private readonly ids: ReadonlySet<string>,
    private readonly dx: number,
    private readonly dy: number,
  ) {}

  apply(doc: InkDocument): void {
    this.shift(doc, this.dx, this.dy);
  }

  invert(doc: InkDocument): void {
    this.shift(doc, -this.dx, -this.dy);
  }

  private shift(doc: InkDocument, dx: number, dy: number): void {
    for (const stroke of primaryRegion(doc).strokes) {
      if (!this.ids.has(stroke.id)) continue;
      for (let i = 0; i < stroke.pts.length; i += POINT_STRIDE) {
        stroke.pts[i] += dx;
        stroke.pts[i + 1] += dy;
      }
    }
    for (const image of doc.images ?? []) {
      if (!this.ids.has(image.id)) continue;
      image.x += dx;
      image.y += dy;
    }
    for (const sticker of doc.linkStickers ?? []) {
      if (!this.ids.has(sticker.id)) continue;
      sticker.x += dx;
      sticker.y += dy;
    }
  }
}

/** Remove selected strokes and images, restoring their exact order on undo. */
export class RemoveCanvasObjects implements Command {
  readonly label: string;
  private readonly strokes: RemoveStrokes;
  private removedImages: Array<{ index: number; image: CanvasImage }> = [];
  private removedStickers: Array<{ index: number; sticker: LinkStickerV1 }> = [];

  constructor(
    private readonly ids: ReadonlySet<string>,
    label = "Delete selection",
  ) {
    this.label = label;
    this.strokes = new RemoveStrokes(ids, label);
  }

  apply(doc: InkDocument): void {
    this.strokes.apply(doc);
    this.removedImages = [];
    const images = doc.images ?? [];
    for (let i = images.length - 1; i >= 0; i--) {
      if (!this.ids.has(images[i].id)) continue;
      this.removedImages.push({ index: i, image: images[i] });
      images.splice(i, 1);
    }
    this.removedStickers = [];
    const stickers = doc.linkStickers ?? [];
    for (let i = stickers.length - 1; i >= 0; i--) {
      if (!this.ids.has(stickers[i].id)) continue;
      this.removedStickers.push({ index: i, sticker: stickers[i] });
      stickers.splice(i, 1);
    }
  }

  invert(doc: InkDocument): void {
    this.strokes.invert(doc);
    for (let i = this.removedImages.length - 1; i >= 0; i--) {
      const { index, image } = this.removedImages[i];
      (doc.images ??= []).splice(index, 0, image);
    }
    for (let i = this.removedStickers.length - 1; i >= 0; i--) {
      const { index, sticker } = this.removedStickers[i];
      (doc.linkStickers ??= []).splice(index, 0, sticker);
    }
  }
}

/**
 * Replace a bounded set of strokes with edited snapshots.  Selection edits
 * (colour, thickness and geometric scale) use this command so each toolbar
 * action is one exact, undoable step without cloning the whole document.
 */
export class ReplaceStrokes implements Command {
  private readonly beforeById: ReadonlyMap<string, Stroke>;
  private readonly afterById: ReadonlyMap<string, Stroke>;

  constructor(
    before: readonly Stroke[],
    after: readonly Stroke[],
    readonly label = "Edit selection",
  ) {
    this.beforeById = new Map(before.map((stroke) => [stroke.id, cloneStroke(stroke)]));
    this.afterById = new Map(after.map((stroke) => [stroke.id, cloneStroke(stroke)]));
  }

  apply(doc: InkDocument): void {
    this.replace(doc, this.afterById);
  }

  invert(doc: InkDocument): void {
    this.replace(doc, this.beforeById);
  }

  private replace(doc: InkDocument, replacements: ReadonlyMap<string, Stroke>): void {
    const strokes = primaryRegion(doc).strokes;
    for (let i = 0; i < strokes.length; i++) {
      const replacement = replacements.get(strokes[i].id);
      if (replacement) strokes[i] = cloneStroke(replacement);
    }
  }
}

/** Replace a bounded set of image snapshots (resize and mixed selection edits). */
export class ReplaceImages implements Command {
  private readonly beforeById: ReadonlyMap<string, CanvasImage>;
  private readonly afterById: ReadonlyMap<string, CanvasImage>;

  constructor(
    before: readonly CanvasImage[],
    after: readonly CanvasImage[],
    readonly label = "Edit images",
  ) {
    this.beforeById = new Map(before.map((image) => [image.id, cloneImage(image)]));
    this.afterById = new Map(after.map((image) => [image.id, cloneImage(image)]));
  }

  apply(doc: InkDocument): void {
    this.replace(doc, this.afterById);
  }

  invert(doc: InkDocument): void {
    this.replace(doc, this.beforeById);
  }

  private replace(doc: InkDocument, replacements: ReadonlyMap<string, CanvasImage>): void {
    const images = doc.images ?? [];
    for (let i = 0; i < images.length; i++) {
      const replacement = replacements.get(images[i].id);
      if (replacement) images[i] = cloneImage(replacement);
    }
  }
}

/** Replace bounded link-sticker snapshots (selection resize). */
export class ReplaceLinkStickers implements Command {
  private readonly beforeById: ReadonlyMap<string, LinkStickerV1>;
  private readonly afterById: ReadonlyMap<string, LinkStickerV1>;

  constructor(
    before: readonly LinkStickerV1[],
    after: readonly LinkStickerV1[],
    readonly label = "Edit link stickers",
  ) {
    this.beforeById = new Map(before.map((sticker) => [sticker.id, cloneLinkSticker(sticker)]));
    this.afterById = new Map(after.map((sticker) => [sticker.id, cloneLinkSticker(sticker)]));
  }

  apply(doc: InkDocument): void {
    this.replace(doc, this.afterById);
  }

  invert(doc: InkDocument): void {
    this.replace(doc, this.beforeById);
  }

  private replace(doc: InkDocument, replacements: ReadonlyMap<string, LinkStickerV1>): void {
    const stickers = doc.linkStickers ?? [];
    for (let i = 0; i < stickers.length; i++) {
      const replacement = replacements.get(stickers[i].id);
      if (replacement) stickers[i] = cloneLinkSticker(replacement);
    }
  }
}

/** Apply several bounded commands atomically in the history stack. */
export class CompositeCommand implements Command {
  constructor(
    private readonly commands: readonly Command[],
    readonly label = "Edit selection",
  ) {}

  apply(doc: InkDocument): void {
    for (const command of this.commands) command.apply(doc);
  }

  invert(doc: InkDocument): void {
    for (let i = this.commands.length - 1; i >= 0; i--) this.commands[i].invert(doc);
  }
}

function cloneStroke(stroke: Stroke): Stroke {
  return {
    ...stroke,
    pts: [...stroke.pts],
    style: stroke.style
      ? {
          ...stroke.style,
          pressure: { ...stroke.style.pressure },
          freehand: { ...stroke.style.freehand },
        }
      : undefined,
  };
}

function cloneImage(image: CanvasImage): CanvasImage {
  return { ...image };
}

function cloneLinkSticker(sticker: LinkStickerV1): LinkStickerV1 {
  return {
    ...sticker,
    target: { ...sticker.target },
    sourceObjectIds: sticker.sourceObjectIds ? [...sticker.sourceObjectIds] : undefined,
  };
}

/** Remove every stroke in the primary region. */
export class ClearRegion implements Command {
  readonly label = "Clear";
  private removed: Stroke[] = [];
  private removedImages: CanvasImage[] = [];
  private removedStickers: LinkStickerV1[] = [];

  apply(doc: InkDocument): void {
    const region = primaryRegion(doc);
    this.removed = region.strokes;
    region.strokes = [];
    this.removedImages = doc.images ?? [];
    doc.images = [];
    this.removedStickers = doc.linkStickers ?? [];
    doc.linkStickers = [];
  }

  invert(doc: InkDocument): void {
    primaryRegion(doc).strokes = this.removed;
    doc.images = this.removedImages;
    doc.linkStickers = this.removedStickers;
  }
}
