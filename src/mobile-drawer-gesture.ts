import type { Workspace } from "obsidian";

interface SwipeEventLike {
  direction?: unknown;
  points?: unknown;
}

type DrawerState = Pick<Workspace, "leftSplit" | "rightSplit">;

/**
 * Obsidian mobile opens either drawer from the same one-finger horizontal
 * workspace event. Suppress that event only while both drawers are closed;
 * button/command toggles do not travel through this path.
 */
export function shouldBlockDrawerOpen(
  workspace: DrawerState,
  eventName: string,
  payload: unknown,
): boolean {
  if (eventName !== "swipe" || !isSwipeEvent(payload)) return false;
  return (
    payload.points === 1 &&
    payload.direction === "x" &&
    workspace.leftSplit.collapsed &&
    workspace.rightSplit.collapsed
  );
}

/**
 * Install a reversible filter around Obsidian's public Events.trigger method.
 * The enabled flag also makes cleanup safe if another wrapper is installed
 * after ours and still retains a reference to this function.
 */
export function installMobileDrawerOpenGuard(workspace: Workspace): () => void {
  // eslint-disable-next-line @typescript-eslint/unbound-method -- Preserve the exact current method so unload restores earlier wrappers.
  const originalTrigger = workspace.trigger;
  let enabled = true;

  const guardedTrigger: Workspace["trigger"] = function (this: Workspace, name, ...data): void {
    if (enabled && shouldBlockDrawerOpen(workspace, name, data[0])) return;
    originalTrigger.call(this, name, ...data);
  };

  workspace.trigger = guardedTrigger;
  return () => {
    enabled = false;
    if (workspace.trigger === guardedTrigger) workspace.trigger = originalTrigger;
  };
}

function isSwipeEvent(payload: unknown): payload is SwipeEventLike {
  return typeof payload === "object" && payload !== null;
}
