import type { Workspace } from "obsidian";
import { describe, expect, it, vi } from "vitest";
import {
  installMobileDrawerOpenGuard,
  shouldBlockDrawerOpen,
} from "../../src/mobile-drawer-gesture";

function drawerState(leftCollapsed = true, rightCollapsed = true) {
  return {
    leftSplit: { collapsed: leftCollapsed },
    rightSplit: { collapsed: rightCollapsed },
  } as Pick<Workspace, "leftSplit" | "rightSplit">;
}

describe("mobile drawer gesture guard", () => {
  it("blocks one-finger horizontal opening gestures in both directions", () => {
    const workspace = drawerState();
    expect(shouldBlockDrawerOpen(workspace, "swipe", { points: 1, direction: "x" })).toBe(true);
  });

  it("preserves vertical, multi-touch, non-swipe, and drawer-closing events", () => {
    expect(shouldBlockDrawerOpen(drawerState(), "swipe", { points: 1, direction: "y" })).toBe(
      false,
    );
    expect(shouldBlockDrawerOpen(drawerState(), "swipe", { points: 2, direction: "x" })).toBe(
      false,
    );
    expect(shouldBlockDrawerOpen(drawerState(), "layout-change", undefined)).toBe(false);
    expect(
      shouldBlockDrawerOpen(drawerState(false, true), "swipe", { points: 1, direction: "x" }),
    ).toBe(false);
    expect(
      shouldBlockDrawerOpen(drawerState(true, false), "swipe", { points: 1, direction: "x" }),
    ).toBe(false);
  });

  it("restores the original trigger on cleanup", () => {
    const trigger = vi.fn();
    const workspace = {
      ...drawerState(),
      trigger,
    } as unknown as Workspace;
    const restore = installMobileDrawerOpenGuard(workspace);

    workspace.trigger("swipe", { points: 1, direction: "x" });
    expect(trigger).not.toHaveBeenCalled();

    workspace.trigger("swipe", { points: 2, direction: "x" });
    expect(trigger).toHaveBeenCalledOnce();

    restore();
    expect(workspace.trigger).toBe(trigger);
    workspace.trigger("swipe", { points: 1, direction: "x" });
    expect(trigger).toHaveBeenCalledTimes(2);
  });
});
