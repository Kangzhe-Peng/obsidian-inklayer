import { Modal, Notice, type App, type TFile } from "obsidian";
import {
  applyTextChange,
  proposeDisplayMathRepair,
  scanMathDelimiters,
  type DisplayMathRecoveryProposal,
} from "../input/math-delimiter-model";

function positionLabel(source: string, position: number): string {
  const before = source.slice(0, position);
  const line = before.split(/\r?\n/).length;
  const lastNewline = before.lastIndexOf("\n");
  const column = position - (lastNewline < 0 ? 0 : lastNewline + 1) + 1;
  return `line ${line}, column ${column}`;
}

function previewText(source: string, proposal: DisplayMathRecoveryProposal): string {
  const contextStart = Math.max(0, proposal.insertionAt - 180);
  const contextEnd = Math.min(
    source.length,
    proposal.insertionAt + Math.max(180, proposal.insertion.length),
  );
  const before = source.slice(contextStart, proposal.insertionAt);
  const after = source.slice(proposal.insertionAt, contextEnd);
  return `${contextStart > 0 ? "…" : ""}${before}⟦insert ${JSON.stringify(proposal.insertion)}⟧${after}${contextEnd < source.length ? "…" : ""}`;
}

export class MathDelimiterRecoveryModal extends Modal {
  private readonly file: TFile;
  private readonly snapshot: string;
  private readonly proposal: DisplayMathRecoveryProposal | null;
  private applying = false;

  constructor(app: App, file: TFile, snapshot: string) {
    super(app);
    this.file = file;
    this.snapshot = snapshot;
    const scan = scanMathDelimiters(snapshot);
    this.proposal = proposeDisplayMathRepair(snapshot, scan);
  }

  override onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.createEl("h2", { text: "Repair unclosed display math" });

    const scan = scanMathDelimiters(this.snapshot);
    if (scan.unmatchedDisplay.length === 0) {
      contentEl.createEl("p", { text: "No unclosed display math delimiter was found." });
      return;
    }

    const locations = scan.unmatchedDisplay
      .map((position) => positionLabel(this.snapshot, position))
      .join(", ");
    contentEl.createEl("p", {
      text: `Unclosed $$ found at ${locations}.`,
    });

    if (!this.proposal) {
      contentEl.createEl("p", {
        text: "The location is ambiguous because there is more than one unclosed display delimiter. No change will be made.",
      });
      return;
    }

    contentEl.createEl("p", {
      text:
        this.proposal.target === "next-inkedmark"
          ? "Proposed repair: insert the closing $$ immediately before the next inklayer block."
          : "Proposed repair: insert the closing $$ at the end of this note.",
    });
    contentEl.createEl("pre", { text: previewText(this.snapshot, this.proposal) });

    const buttons = contentEl.createDiv({ cls: "mathink-delimiter-recovery-buttons" });
    buttons.createEl("button", { text: "Cancel" }).addEventListener("click", () => this.close());
    const apply = buttons.createEl("button", { text: "Apply repair", cls: "mod-cta" });
    apply.addEventListener("click", () => void this.applyRepair());
  }

  override onClose(): void {
    this.contentEl.empty();
  }

  private async applyRepair(): Promise<void> {
    if (!this.proposal || this.applying) return;
    this.applying = true;
    let written = false;
    try {
      await this.app.vault.process(this.file, (current) => {
        if (current !== this.snapshot) return current;
        written = true;
        return applyTextChange(
          current,
          this.proposal?.insertionAt ?? current.length,
          this.proposal?.insertionAt ?? current.length,
          this.proposal?.insertion ?? "",
        );
      });
      if (written) {
        new Notice("inklayer: display math repair applied.");
        this.close();
      } else {
        new Notice("inklayer: note changed during preview; repair was not applied.", 8000);
        this.close();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      new Notice(`inklayer: display math repair failed: ${message}`, 8000);
    } finally {
      this.applying = false;
    }
  }
}
