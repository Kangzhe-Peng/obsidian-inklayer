import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  BLOCK_LABEL,
  FRONTMATTER_FLAG,
  FRONTMATTER_VERSION,
  PLUGIN_ID,
  VIEW_TYPE_INK,
} from "../../src/constants";

const read = (path: string): string => readFileSync(join(process.cwd(), path), "utf8");

describe("inklayer public identity and legacy compatibility", () => {
  it("keeps the plugin ID, manifest and planned package version aligned", () => {
    const manifest = JSON.parse(read("manifest.json")) as {
      id: string; name: string; version: string; author: string; authorUrl: string;
    };
    const pkg = JSON.parse(read("package.json")) as { name: string; version: string };
    expect(PLUGIN_ID).toBe("inklayer");
    expect(manifest.id).toBe(PLUGIN_ID);
    expect(manifest.name).toBe("inklayer");
    expect(pkg.name).toBe("obsidian-inklayer");
    expect(pkg.version).toBe(manifest.version);
    expect(manifest.version).toBe("0.1.0");
    expect(manifest.author).toBe("Kangzhe Peng");
    expect(manifest.authorUrl).toBe("https://github.com/Kangzhe-Peng");
  });

  it("preserves legacy document markers and the internal view namespace", () => {
    expect(BLOCK_LABEL).toBe("inkedmark");
    expect(FRONTMATTER_FLAG).toBe("inkedmark");
    expect(FRONTMATTER_VERSION).toBe("inkedmark-version");
    expect(VIEW_TYPE_INK).toBe("inkedmark-view");
    expect(read("styles.css")).toContain(".inkedmark-");
  });

  it("uses manifest IDs for PDF workers and new project support links", () => {
    expect(read("src/main.ts")).toContain("configurePdfWorker(this.app, this.manifest.id)");
    expect(read("src/view/ink-view.ts")).toContain("configurePdfWorker(this.app, this.plugin.manifest.id)");
    const settings = read("src/settings.ts");
    expect(settings).toContain("https://github.com/Kangzhe-Peng/obsidian-inklayer/issues");
    expect(settings).not.toContain("support@inkedmark.com");
    expect(settings).not.toContain("https://ko-fi.com/inkedmark");
    expect(settings).not.toContain("https://github.com/pcrausaz/obsidian-inkedmark/issues");
  });
});
