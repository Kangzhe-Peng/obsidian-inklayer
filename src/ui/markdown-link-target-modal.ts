import { FuzzySuggestModal, type App, type CachedMetadata, type TFile } from "obsidian";
import type { MarkdownLinkTargetV1 } from "../model/link-sticker";
import {
  collectMarkdownLinkSubpathChoicesFromMarkdown,
  type MarkdownLinkSubpathChoice,
} from "../model/markdown-link-targets";

export type { MarkdownLinkSubpathChoice } from "../model/markdown-link-targets";

/** Searchable Vault Markdown picker used by the selection link action. */
export class MarkdownLinkTargetModal extends FuzzySuggestModal<TFile> {
  private readonly files: TFile[];

  constructor(
    app: App,
    currentFilePath: string | null,
    private readonly onChoose: (file: TFile) => void,
  ) {
    super(app);
    this.files = app.vault
      .getMarkdownFiles()
      .filter((file) => file.path !== currentFilePath)
      .sort((left, right) => left.path.localeCompare(right.path));
    this.setPlaceholder("Choose a Markdown note…");
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "choose note" },
      { command: "esc", purpose: "cancel" },
    ]);
  }

  getItems(): TFile[] {
    return this.files;
  }

  getItemText(file: TFile): string {
    return file.path;
  }

  onChooseItem(file: TFile): void {
    this.onChoose(file);
  }
}

/** Second-stage picker for a file overview, heading, or block ID target. */
export class MarkdownLinkSubpathModal extends FuzzySuggestModal<MarkdownLinkSubpathChoice> {
  constructor(
    app: App,
    file: TFile,
    private readonly choices: readonly MarkdownLinkSubpathChoice[],
    private readonly onChoose: (choice: MarkdownLinkSubpathChoice) => void,
  ) {
    super(app);
    this.setPlaceholder(`Choose a heading or block in ${file.basename}…`);
    this.setInstructions([
      { command: "↑↓", purpose: "navigate" },
      { command: "↵", purpose: "create link sticker" },
      { command: "esc", purpose: "back" },
    ]);
  }

  getItems(): MarkdownLinkSubpathChoice[] {
    return [...this.choices];
  }

  getItemText(choice: MarkdownLinkSubpathChoice): string {
    return choice.label;
  }

  override renderSuggestion(item: { item: MarkdownLinkSubpathChoice }, el: HTMLElement): void {
    const choice = item.item;
    el.createDiv({ text: choice.label });
    const detail = choice.subpath
      ? `${choice.kind === "heading" ? "Heading" : "Block"} · ${choice.subpath}`
      : "Whole note";
    el.createEl("small", { text: detail });
  }

  override onChooseItem(choice: MarkdownLinkSubpathChoice): void {
    this.onChoose(choice);
  }
}

/** Build stable second-stage choices from Obsidian's metadata cache. */
export async function collectMarkdownLinkSubpathChoices(
  app: App,
  file: TFile,
): Promise<MarkdownLinkSubpathChoice[]> {
  const cache = app.metadataCache.getFileCache(file);
  const choices = collectFromCache(cache);
  if (choices.length > 1) return choices;
  try {
    const source = await app.vault.cachedRead(file);
    return collectMarkdownLinkSubpathChoicesFromMarkdown(source);
  } catch {
    return choices;
  }
}

function collectFromCache(cache: CachedMetadata | null): MarkdownLinkSubpathChoice[] {
  const choices: MarkdownLinkSubpathChoice[] = [{ label: "File overview", kind: "file" }];
  const headings = cache?.headings ?? [];
  const stack: Array<{ level: number; heading: string }> = [];
  for (const heading of headings) {
    while (stack.length > 0 && stack[stack.length - 1].level >= heading.level) stack.pop();
    stack.push({ level: heading.level, heading: heading.heading });
    const subpath = `#${stack.map((item) => item.heading).join("#")}`;
    choices.push({
      label: `${"  ".repeat(Math.max(0, stack.length - 1))}${heading.heading}`,
      subpath,
      kind: "heading",
      line: heading.position.start.line,
    });
  }
  for (const id of Object.keys(cache?.blocks ?? {}).sort()) {
    const normalizedId = id.replace(/^\^/, "");
    if (!/^[-A-Za-z0-9]+$/.test(normalizedId)) continue;
    const line = cache?.blocks?.[id]?.position.start.line;
    choices.push({
      label: `^${normalizedId}`,
      subpath: `#^${normalizedId}`,
      kind: "block",
      line,
    });
  }
  return choices;
}

export function linkTargetFromChoice(
  file: TFile,
  choice: MarkdownLinkSubpathChoice,
): MarkdownLinkTargetV1 {
  return {
    path: file.path,
    label: file.basename,
    ...(choice.subpath ? { subpath: choice.subpath } : {}),
  };
}
