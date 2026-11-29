import { describe, expect, it } from "vitest";
import {
  type InkDocument,
  type CanvasImage,
  type Stroke,
  emptyDocument,
  primaryRegion,
} from "../../src/model/document";
import {
  AddStroke,
  AddImage,
  ClearRegion,
  MoveCanvasObjects,
  RemoveCanvasObjects,
  ReplaceImages,
  MoveStrokes,
  RemoveStrokes,
  ReplaceStrokes,
} from "../../src/model/commands";
import { History } from "../../src/model/history";

function stroke(id: string, pts: number[] = [0, 0, 0.5]): Stroke {
  return { id, color: "#fff", size: 3, tool: "pen", pts };
}

function ids(doc: InkDocument): string[] {
  return primaryRegion(doc).strokes.map((s) => s.id);
}

function image(id: string, x = 10, y = 20): CanvasImage {
  return {
    id,
    path: "./assets/" + id + ".png",
    alt: id,
    x,
    y,
    width: 100,
    height: 50,
    originalWidth: 100,
    originalHeight: 50,
  };
}

describe("AddStroke", () => {
  it("apply appends, invert removes", () => {
    const doc = emptyDocument();
    const cmd = new AddStroke(stroke("s1"));
    cmd.apply(doc);
    expect(ids(doc)).toEqual(["s1"]);
    cmd.invert(doc);
    expect(ids(doc)).toEqual([]);
  });
});

describe("image commands", () => {
  it("adds and removes an image through apply/invert", () => {
    const doc = emptyDocument();
    const cmd = new AddImage(image("img-a"));
    cmd.apply(doc);
    expect(doc.images?.map((item) => item.id)).toEqual(["img-a"]);
    cmd.invert(doc);
    expect(doc.images).toEqual([]);
  });

  it("moves mixed stroke and image selections atomically", () => {
    const doc = emptyDocument();
    primaryRegion(doc).strokes = [stroke("s1", [1, 2, 0.5])];
    doc.images = [image("img-a")];
    const cmd = new MoveCanvasObjects(new Set(["s1", "img-a"]), 4, -2);
    cmd.apply(doc);
    expect(primaryRegion(doc).strokes[0].pts.slice(0, 2)).toEqual([5, 0]);
    expect(doc.images[0]).toMatchObject({ x: 14, y: 18 });
    cmd.invert(doc);
    expect(doc.images[0]).toMatchObject({ x: 10, y: 20 });
  });

  it("deletes and restores mixed selections in their original order", () => {
    const doc = emptyDocument();
    primaryRegion(doc).strokes = [stroke("s1"), stroke("s2")];
    doc.images = [image("img-a"), image("img-b")];
    const cmd = new RemoveCanvasObjects(new Set(["s1", "img-b"]));
    cmd.apply(doc);
    expect(ids(doc)).toEqual(["s2"]);
    expect(doc.images.map((item) => item.id)).toEqual(["img-a"]);
    cmd.invert(doc);
    expect(ids(doc)).toEqual(["s1", "s2"]);
    expect(doc.images.map((item) => item.id)).toEqual(["img-a", "img-b"]);
  });

  it("replaces image snapshots without aliasing UI mutations", () => {
    const doc = emptyDocument();
    const before = image("img-a");
    const after = { ...before, width: 200, height: 100 };
    doc.images = [before];
    const cmd = new ReplaceImages([before], [after]);
    after.width = 999;
    cmd.apply(doc);
    expect(doc.images[0].width).toBe(200);
    cmd.invert(doc);
    expect(doc.images[0].width).toBe(100);
  });
});

describe("RemoveStrokes", () => {
  it("removes by id and restores original positions on invert", () => {
    const doc = emptyDocument();
    primaryRegion(doc).strokes = [stroke("a"), stroke("b"), stroke("c"), stroke("d")];
    const cmd = new RemoveStrokes(new Set(["b", "d"]));
    cmd.apply(doc);
    expect(ids(doc)).toEqual(["a", "c"]);
    cmd.invert(doc);
    expect(ids(doc)).toEqual(["a", "b", "c", "d"]);
  });

  it("is a no-op when nothing matches", () => {
    const doc = emptyDocument();
    primaryRegion(doc).strokes = [stroke("a")];
    const cmd = new RemoveStrokes(new Set(["x"]));
    cmd.apply(doc);
    expect(ids(doc)).toEqual(["a"]);
    cmd.invert(doc);
    expect(ids(doc)).toEqual(["a"]);
  });
});

describe("MoveStrokes", () => {
  it("translates matching strokes and inverts exactly", () => {
    const doc = emptyDocument();
    primaryRegion(doc).strokes = [stroke("a", [10, 20, 1, 30, 40, 1]), stroke("b", [0, 0, 1])];
    const cmd = new MoveStrokes(new Set(["a"]), 5, -3);
    cmd.apply(doc);
    expect(primaryRegion(doc).strokes[0].pts).toEqual([15, 17, 1, 35, 37, 1]);
    expect(primaryRegion(doc).strokes[1].pts).toEqual([0, 0, 1]);
    cmd.invert(doc);
    expect(primaryRegion(doc).strokes[0].pts).toEqual([10, 20, 1, 30, 40, 1]);
  });
});

describe("ReplaceStrokes", () => {
  it("applies and exactly inverts bounded selection edits", () => {
    const doc = emptyDocument();
    const before = stroke("a", [10, 20, 0.5, 30, 40, 0.8]);
    const after = { ...before, color: "#ff0000", size: 6, pts: [5, 10, 0.5, 45, 50, 0.8] };
    primaryRegion(doc).strokes = [before, stroke("b")];
    const cmd = new ReplaceStrokes([before], [after], "Resize selection");
    cmd.apply(doc);
    expect(primaryRegion(doc).strokes[0]).toEqual(after);
    expect(primaryRegion(doc).strokes[1].id).toBe("b");
    cmd.invert(doc);
    expect(primaryRegion(doc).strokes[0]).toEqual(before);
  });

  it("owns snapshots instead of aliasing later UI mutations", () => {
    const doc = emptyDocument();
    const before = stroke("a");
    const after = { ...before, color: "#00ff00", pts: [...before.pts] };
    const cmd = new ReplaceStrokes([before], [after]);
    after.pts[0] = 999;
    primaryRegion(doc).strokes = [before];
    cmd.apply(doc);
    expect(primaryRegion(doc).strokes[0].pts[0]).toBe(0);
  });
});

describe("ClearRegion", () => {
  it("clears and restores", () => {
    const doc = emptyDocument();
    primaryRegion(doc).strokes = [stroke("a"), stroke("b")];
    doc.images = [image("img-a")];
    const cmd = new ClearRegion();
    cmd.apply(doc);
    expect(ids(doc)).toEqual([]);
    expect(doc.images).toEqual([]);
    cmd.invert(doc);
    expect(ids(doc)).toEqual(["a", "b"]);
    expect(doc.images?.map((item) => item.id)).toEqual(["img-a"]);
  });
});

describe("History", () => {
  it("push applies and undo/redo round-trip", () => {
    const doc = emptyDocument();
    const history = new History();
    history.push(doc, new AddStroke(stroke("s1")));
    history.push(doc, new AddStroke(stroke("s2")));
    expect(ids(doc)).toEqual(["s1", "s2"]);
    expect(history.canUndo()).toBe(true);
    expect(history.canRedo()).toBe(false);

    history.undo(doc);
    expect(ids(doc)).toEqual(["s1"]);
    expect(history.canRedo()).toBe(true);

    history.redo(doc);
    expect(ids(doc)).toEqual(["s1", "s2"]);
  });

  it("a new push clears the redo stack", () => {
    const doc = emptyDocument();
    const history = new History();
    history.push(doc, new AddStroke(stroke("s1")));
    history.undo(doc);
    expect(history.canRedo()).toBe(true);
    history.push(doc, new AddStroke(stroke("s2")));
    expect(history.canRedo()).toBe(false);
    expect(ids(doc)).toEqual(["s2"]);
  });

  it("undo/redo return null at the ends", () => {
    const doc = emptyDocument();
    const history = new History();
    expect(history.undo(doc)).toBeNull();
    expect(history.redo(doc)).toBeNull();
  });

  it("honors the history limit (oldest dropped)", () => {
    const doc = emptyDocument();
    const history = new History(2);
    history.push(doc, new AddStroke(stroke("s1")));
    history.push(doc, new AddStroke(stroke("s2")));
    history.push(doc, new AddStroke(stroke("s3")));
    // Only the last two are undoable; s1 is committed permanently.
    history.undo(doc);
    history.undo(doc);
    expect(history.canUndo()).toBe(false);
    expect(ids(doc)).toEqual(["s1"]);
  });

  it("clear empties both stacks", () => {
    const doc = emptyDocument();
    const history = new History();
    history.push(doc, new AddStroke(stroke("s1")));
    history.clear();
    expect(history.canUndo()).toBe(false);
    expect(history.canRedo()).toBe(false);
  });
});
