import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const main = readFileSync(join(process.cwd(), "src", "main.ts"), "utf8");
const toolbar = readFileSync(join(process.cwd(), "src", "view", "toolbar.ts"), "utf8");

describe("mobile swipe integration guards", () => {
  it("installs the reversible drawer-open guard only in the mobile app", () => {
    expect(main).toContain("if (Platform.isMobileApp)");
    expect(main).toContain("this.register(installMobileDrawerOpenGuard(this.app.workspace))");
  });

  it("marks every custom range input with Obsidian's ignore-swipe convention", () => {
    const rangeCount = toolbar.match(/type:\s*"range"/g)?.length ?? 0;
    const guardCount = toolbar.match(/ignoreObsidianSwipe\(slider\)/g)?.length ?? 0;
    expect(rangeCount).toBeGreaterThan(0);
    expect(guardCount).toBe(rangeCount);
    expect(toolbar).toContain('element.dataset.ignoreSwipe = "true"');
  });
});
