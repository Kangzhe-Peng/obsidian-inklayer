export interface MarkdownLinkSubpathChoice {
  label: string;
  subpath?: string;
  kind: "file" | "heading" | "block";
  line?: number;
}

/** Extract file, nested heading, and block-ID targets without Obsidian imports. */
export function collectMarkdownLinkSubpathChoicesFromMarkdown(
  source: string,
): MarkdownLinkSubpathChoice[] {
  const choices: MarkdownLinkSubpathChoice[] = [{ label: "File overview", kind: "file" }];
  const stack: Array<{ level: number; heading: string }> = [];
  const lines = source.split(/\r?\n/);
  for (let line = 0; line < lines.length; line += 1) {
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(lines[line]);
    if (heading) {
      const level = heading[1].length;
      while (stack.length > 0 && stack[stack.length - 1].level >= level) stack.pop();
      stack.push({ level, heading: heading[2].trim() });
      choices.push({
        label: `${"  ".repeat(Math.max(0, stack.length - 1))}${heading[2].trim()}`,
        subpath: `#${stack.map((item) => item.heading).join("#")}`,
        kind: "heading",
        line,
      });
    }
    const block = /(?:^|\s)\^([-A-Za-z0-9-]+)\s*$/.exec(lines[line]);
    if (block)
      choices.push({ label: `^${block[1]}`, subpath: `#^${block[1]}`, kind: "block", line });
  }
  return choices;
}
