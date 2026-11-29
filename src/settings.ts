import {
  type App,
  Platform,
  PluginSettingTab,
  requireApiVersion,
  Setting,
  type SettingDefinitionItem,
  type TextComponent,
} from "obsidian";
import {
  DEFAULT_HIGHLIGHTER_ALPHA,
  DEFAULT_ERASER_SIZE,
  DEFAULT_PAPER_WIDTH,
  MAX_PAPER_WIDTH,
  MIN_PAPER_WIDTH,
  PALETTE,
  SIZES,
  TROCR_MODELS,
  TROCR_PROVIDER_ID,
  type TrocrSize,
} from "./constants";
import { MANUAL_PROVIDER_ID } from "./recognition/manual";
import {
  DEFAULT_MODELS,
  LLM_PROVIDER_ID,
  type LlmVendor,
  VENDOR_LABELS,
  VENDORS,
  chatCompletionsUrl,
  isPlainHttpUrl,
} from "./recognition/llm-request";
import { providerLabel } from "./recognition/registry";
import type InkedMarkPlugin from "./main";
import { defaultPenPresets, type PenPresetV1 } from "./ink/presets";
import {
  DEFAULT_PAGE_TEMPLATE,
  DEFAULT_PAGE_TEMPLATE_SPACING,
  MAX_PAGE_TEMPLATE_SPACING,
  MIN_PAGE_TEMPLATE_SPACING,
  PAPER_COLOR_PRESETS,
  normalizePageColor,
  type PageColor,
  type PageTemplate,
} from "./model/page-template";
import {
  DEFAULT_COMPACT_TAB_HEIGHT,
  DEFAULT_COMPACT_VIEW_HEADER_HEIGHT,
  MAX_COMPACT_TAB_HEIGHT,
  MAX_COMPACT_VIEW_HEADER_HEIGHT,
  MIN_COMPACT_TAB_HEIGHT,
  MIN_COMPACT_VIEW_HEADER_HEIGHT,
  normalizeCompactTabHeight,
  normalizeCompactViewHeaderHeight,
} from "./model/compact-chrome";
import {
  DEFAULT_PREDICTION_DISTANCE_PX,
  MAX_PREDICTION_DISTANCE_PX,
  MIN_PREDICTION_DISTANCE_PX,
  type WetPreviewScheduling,
} from "./input/wet-preview";

export type ToolId = "pen" | "highlighter" | "eraser" | "select";
export type PointerInputMode = "pointermove" | "raw";

export interface InkedMarkSettings {
  /** One-shot migration for device-specific unsafe input experiment defaults. */
  inputSafetyRevision: number;
  /** One-shot migrations for visual tuning, lighter highlighters, and pen geometry v2. */
  visualTuningRevision: number;
  penPresets: PenPresetV1[];
  activePresetId: string;
  penBoxDock: "left" | "right";
  penBoxOffsetY: number;
  pressureEnabled: boolean;
  defaultTool: ToolId;
  customColors: string[];
  defaultColor: string;
  defaultSize: number;
  eraserSize: number;
  highlighterAlpha: number;
  paperWidth: number;
  paperTemplate: PageTemplate;
  paperTemplateSpacing: number;
  paperColor: PageColor;
  /** Obsidian tab strip height while a inklayer view is active on mobile. */
  compactTabHeight: number;
  /** Obsidian view-header height while a inklayer view is active on mobile. */
  compactViewHeaderHeight: number;
  recognitionProviderId: string;
  twoFileStorage: boolean;
  desynchronizedCanvas: boolean;
  /** Current short-stroke latency A/B arm. */
  wetPreviewScheduling: WetPreviewScheduling;
  /** Prefer pointerrawupdate for measured pen samples, with pointermove fallback/deduplication. */
  pointerInputMode: PointerInputMode;
  /** Show bounded browser/local prediction on the temporary wet layer only. */
  predictedInk: boolean;
  /** Maximum predicted extension in screen CSS pixels. */
  predictionDistancePx: number;
  /** Idle delay before serializing and asking Obsidian to save a changed ink note. */
  saveDebounceMs: number;
  /** On-screen raw pointer-event overlay for input diagnostics. */
  debugHud: boolean;
  inputLabDeviceModel: string;
  inputLabStylus: string;
  inputLabOperatingSystem: string;
  inputLabObsidianVersion: string;
  inputLabWebViewVersion: string;
  /** Whether the one-time iPad "disable Scribble" notice has been shown. */
  scribbleNoticeShown: boolean;
  /** Last plugin version whose changelog the user has been shown. */
  lastSeenVersion: string;
  /** Cloud recognition (BYOK) configuration. */
  llmVendor: LlmVendor;
  /** Empty string means "use the vendor's default model". */
  llmModel: string;
  llmApiKey: string;
  /** OpenAI-compatible base URL for the `custom` vendor (self-hosted servers). */
  llmBaseUrl: string;
  /**
   * Key sent only to the custom endpoint — kept separate from `llmApiKey` so
   * a cloud vendor secret can never leak to an arbitrary user-configured URL.
   */
  llmCustomApiKey: string;
  /** User has acknowledged that cloud recognition sends ink off-device. */
  cloudConsentGiven: boolean;
  /** Separate consent for the user-configured custom endpoint. */
  customConsentGiven: boolean;
  /** Run cloud recognition automatically after the ink has been idle. */
  autoRecognize: boolean;
  /** Expose the experimental on-device (TrOCR) recognizer. */
  experimentalTrocr: boolean;
  /** On-device model size (accuracy vs download/speed). */
  trocrModel: TrocrSize;
}

export const DEFAULT_SETTINGS: InkedMarkSettings = {
  inputSafetyRevision: 1,
  visualTuningRevision: 3,
  penPresets: defaultPenPresets(),
  activePresetId: "math-black",
  penBoxDock: "left",
  penBoxOffsetY: 160,
  pressureEnabled: true,
  defaultTool: "pen",
  customColors: [],
  defaultColor: PALETTE[0],
  defaultSize: SIZES[1],
  eraserSize: DEFAULT_ERASER_SIZE,
  highlighterAlpha: DEFAULT_HIGHLIGHTER_ALPHA,
  paperWidth: DEFAULT_PAPER_WIDTH,
  paperTemplate: DEFAULT_PAGE_TEMPLATE,
  paperTemplateSpacing: DEFAULT_PAGE_TEMPLATE_SPACING,
  paperColor: "#ffffff",
  compactTabHeight: DEFAULT_COMPACT_TAB_HEIGHT,
  compactViewHeaderHeight: DEFAULT_COMPACT_VIEW_HEADER_HEIGHT,
  recognitionProviderId: MANUAL_PROVIDER_ID,
  twoFileStorage: false,
  desynchronizedCanvas: true,
  wetPreviewScheduling: "hybrid",
  pointerInputMode: "pointermove",
  predictedInk: false,
  predictionDistancePx: DEFAULT_PREDICTION_DISTANCE_PX,
  saveDebounceMs: 3000,
  debugHud: false,
  inputLabDeviceModel: "",
  inputLabStylus: "",
  inputLabOperatingSystem: "",
  inputLabObsidianVersion: "",
  inputLabWebViewVersion: "",
  scribbleNoticeShown: false,
  lastSeenVersion: "",
  llmVendor: "siliconflow",
  llmModel: "",
  llmApiKey: "",
  llmBaseUrl: "",
  llmCustomApiKey: "",
  cloudConsentGiven: false,
  customConsentGiven: false,
  autoRecognize: false,
  experimentalTrocr: false,
  trocrModel: "small",
};

const TOOL_LABELS: Record<ToolId, string> = {
  pen: "Pen",
  highlighter: "Highlighter",
  eraser: "Eraser",
  select: "Select",
};

interface CalloutText {
  title: string;
  body: string;
}

const SCRIBBLE_CALLOUT: CalloutText = {
  title: "iPad: turn off Scribble for reliable handwriting",
  body:
    "iPadOS “Scribble” intercepts fast Apple Pencil strokes before inklayer " +
    "receives them, causing missing strokes. Disable it in the iPad Settings app: " +
    "Apple Pencil → Scribble (off).",
};

const URL_ERROR_CALLOUT: CalloutText = {
  title: "Incomplete endpoint URL",
  body:
    "Enter the full URL including the scheme, e.g. http://localhost:11434/v1 or " +
    "https://yourbox.your-tailnet.ts.net/v1.",
};

const PAPER_WIDTH_CALLOUT: CalloutText = {
  title: "Paper width out of range",
  body:
    "Enter a whole number of pixels between 320 and 4096 (e.g. 1024). " +
    "The last valid width stays active until then.",
};

const HTTP_WARNING_CALLOUT: CalloutText = {
  title: "Plain-HTTP endpoints often fail on iPhone/iPad",
  body:
    "For access from mobile devices, expose the server over HTTPS — for example " +
    "with “tailscale serve” or a Cloudflare Tunnel (see SELF_HOSTING.md). " +
    "Also note that “localhost” on an iPad is the iPad itself, not your server.",
};

/** Hex swatches parsed from the comma-separated custom-colors field. */
function parseCustomColors(value: string): string[] {
  return value
    .split(",")
    .map((c) => c.trim())
    .filter((c) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(c));
}

/** True when a non-empty endpoint URL cannot be resolved to a chat URL. */
function endpointUrlInvalid(url: string): boolean {
  if (!url) return false;
  try {
    chatCompletionsUrl(url);
    return false;
  } catch {
    return true;
  }
}

function buildCallout(parent: HTMLElement, callout: CalloutText): HTMLDivElement {
  const el = parent.createDiv({ cls: "inkedmark-callout" });
  el.createDiv({ cls: "inkedmark-callout-title", text: callout.title });
  el.createDiv({ text: callout.body });
  return el;
}

function buildSupportFooter(parent: HTMLElement): void {
  const support = parent.createDiv({ cls: "inkedmark-support" });
  support.appendText("inklayer questions or bug reports: ");
  support.createEl("a", {
    text: "Project repository",
    href: "https://github.com/Kangzhe-Peng/obsidian-inklayer",
  });
  support.appendText(" · ");
  support.createEl("a", {
    text: "Report an issue",
    href: "https://github.com/Kangzhe-Peng/obsidian-inklayer/issues",
  });
}

export class InkedMarkSettingTab extends PluginSettingTab {
  constructor(
    app: App,
    private readonly plugin: InkedMarkPlugin,
  ) {
    super(app, plugin);
  }

  /**
   * Whether the Paper width field currently holds out-of-range text. Render
   * state only — the persisted setting always keeps the last valid value.
   */
  private paperWidthInvalid = false;

  /**
   * Re-render the tab on whichever settings API this Obsidian build uses.
   * On ≥ 1.13 the tab renders from `getSettingDefinitions()`, and rendering
   * the legacy layout there would paint a second, imperative copy of the UI.
   * `requireApiVersion` is the guard the plugin-review scanner recognizes for
   * calling APIs newer than minAppVersion.
   */
  refresh(): void {
    if (requireApiVersion("1.13.0")) this.update();
    else this.renderLegacy();
  }

  // -------------------------------------------------------------------------
  // Declarative settings (Obsidian ≥ 1.13). The imperative display() at the
  // bottom of this class is the fallback for older installs — when changing a
  // setting, keep both in sync.
  // -------------------------------------------------------------------------

  override getSettingDefinitions(): SettingDefinitionItem[] {
    const settings = this.plugin.settings;
    const customKey = VENDORS[settings.llmVendor].userEndpoint;

    const providerOptions: Record<string, string> = {};
    for (const id of this.plugin.providers.keys()) {
      if (id === TROCR_PROVIDER_ID && (!settings.experimentalTrocr || Platform.isMobileApp)) {
        continue;
      }
      providerOptions[id] = providerLabel(id);
    }

    return [
      {
        name: "",
        searchable: false,
        visible: Platform.isIosApp && Platform.isTablet,
        render: (setting) => this.renderBlock(setting, (el) => buildCallout(el, SCRIBBLE_CALLOUT)),
      },
      {
        name: "Pressure sensitivity",
        desc: "Use pen pressure to vary stroke width (pen/stylus only).",
        aliases: ["stylus", "Apple Pencil"],
        control: { type: "toggle", key: "pressureEnabled" },
      },
      {
        name: "Desynchronized canvas",
        desc: "Low-latency rendering hint. Turn off if ink looks corrupted on your device (historically flaky on iOS WebKit).",
        aliases: ["latency", "glitch", "artifacts"],
        control: { type: "toggle", key: "desynchronizedCanvas" },
      },
      {
        name: "inklayer tab bar height",
        desc: "Obsidian tab-strip height while a handwriting page is active. Other views keep the theme default.",
        aliases: ["compact chrome", "tabs", "toolbar height"],
        control: {
          type: "slider",
          key: "compactTabHeight",
          min: MIN_COMPACT_TAB_HEIGHT,
          max: MAX_COMPACT_TAB_HEIGHT,
          step: 1,
        },
      },
      {
        name: "inklayer title bar height",
        desc: "Obsidian navigation/title-row height while a handwriting page is active.",
        aliases: ["view header", "navigation height", "compact chrome"],
        control: {
          type: "slider",
          key: "compactViewHeaderHeight",
          min: MIN_COMPACT_VIEW_HEADER_HEIGHT,
          max: MAX_COMPACT_VIEW_HEADER_HEIGHT,
          step: 1,
        },
      },
      {
        name: "Paper width",
        desc: "Logical width for new paper rolls, in world pixels. Existing documents keep their stored width.",
        aliases: ["canvas size", "page width"],
        render: (setting) => {
          // A plain text input, not a `number` control: the number control's
          // min/max clamp keystrokes silently, so out-of-range input could
          // never reach the user as feedback.
          this.paperWidthInvalid = false;
          setting.addText((text) =>
            text.setValue(String(this.plugin.settings.paperWidth)).onChange(async (value) => {
              const parsed = Number.parseInt(value, 10);
              const valid =
                Number.isFinite(parsed) && parsed >= MIN_PAPER_WIDTH && parsed <= MAX_PAPER_WIDTH;
              this.paperWidthInvalid = !valid;
              // The callout below keys its visibility off paperWidthInvalid.
              // (The version guard only satisfies minAppVersion linting — this
              // declarative-path callback cannot run below 1.13.)
              if (requireApiVersion("1.13.0")) this.refreshDomState();
              if (valid) {
                this.plugin.settings.paperWidth = parsed;
                await this.plugin.saveSettings();
              }
            }),
          );
        },
      },
      {
        name: "",
        searchable: false,
        visible: () => this.paperWidthInvalid,
        render: (setting) =>
          this.renderBlock(setting, (el) => buildCallout(el, PAPER_WIDTH_CALLOUT)),
      },
      {
        name: "Eraser diameter",
        desc: "Default eraser footprint in screen pixels. You can also adjust an eraser preset from the Pen Box.",
        aliases: ["eraser size", "rubber"],
        control: { type: "slider", key: "eraserSize", min: 8, max: 128, step: 1 },
      },
      {
        name: "Default page background",
        desc: "Initial paper for new handwriting documents. Each document then stores and locks its own paper geometry.",
        aliases: ["paper template", "lines", "squares"],
        control: {
          type: "dropdown",
          key: "paperTemplate",
          options: { plain: "Plain", ruled: "Ruled", grid: "Grid" },
        },
      },
      {
        name: "Default page line spacing",
        desc: "Initial ruled/grid spacing for new documents, in world-space logical pixels.",
        aliases: ["grid spacing", "ruled spacing"],
        control: {
          type: "slider",
          key: "paperTemplateSpacing",
          min: MIN_PAGE_TEMPLATE_SPACING,
          max: MAX_PAGE_TEMPLATE_SPACING,
          step: 2,
        },
      },
      {
        name: "Default paper color",
        desc: "Initial paper color for new handwriting documents. Existing documents keep their own stored color.",
        aliases: ["page color", "paper colour"],
        control: { type: "dropdown", key: "paperColor", options: PAPER_COLOR_PRESETS },
      },
      {
        name: "Default ink color",
        desc: "Color selected when a new ink note opens.",
        aliases: ["pen color"],
        control: { type: "color", key: "defaultColor" },
      },
      {
        name: "Default tool",
        desc: "Tool selected when an ink note opens.",
        control: { type: "dropdown", key: "defaultTool", options: TOOL_LABELS },
      },
      {
        name: "Default stroke size",
        desc: "Stroke thickness selected when an ink note opens.",
        aliases: ["pen size", "line width"],
        control: {
          type: "dropdown",
          key: "defaultSize",
          options: Object.fromEntries(SIZES.map((size) => [String(size), String(size)])),
        },
      },
      {
        name: "Highlighter opacity",
        desc: "Transparency of highlighter strokes.",
        aliases: ["transparency", "alpha"],
        control: { type: "slider", key: "highlighterAlpha", min: 10, max: 100, step: 5 },
      },
      {
        name: "Custom colors",
        desc: "Extra palette swatches, as comma-separated hex (e.g. #ff8800, #00ccaa).",
        aliases: ["palette"],
        control: { type: "text", key: "customColors", placeholder: "#ff8800, #00ccaa" },
      },
      {
        name: "Handwriting recognition",
        desc:
          "Provider that turns strokes into searchable text. Manual = you type the transcription; " +
          "Cloud AI sends an image of the ink to a vision model using your own API key.",
        aliases: ["OCR", "handwriting to text"],
        control: { type: "dropdown", key: "recognitionProviderId", options: providerOptions },
      },
      {
        type: "group",
        visible: () => this.plugin.settings.recognitionProviderId === LLM_PROVIDER_ID,
        items: [
          {
            name: "Cloud AI vendor",
            desc: "Service that receives recognition requests — bring your own API key.",
            aliases: [
              "SiliconFlow",
              "Kimi",
              "Anthropic",
              "Claude",
              "OpenAI",
              "GPT",
              "Gemini",
              "OpenRouter",
            ],
            control: { type: "dropdown", key: "llmVendor", options: VENDOR_LABELS },
          },
          {
            name: "Endpoint URL",
            desc:
              "OpenAI-compatible base URL, including /v1 where the server uses one — " +
              "works with Ollama, LM Studio, llama.cpp, vLLM, LocalAI. See SELF_HOSTING.md " +
              "in the plugin repository for setup guides.",
            aliases: ["self-hosted", "local server"],
            visible: () => VENDORS[this.plugin.settings.llmVendor].userEndpoint,
            render: (setting) => {
              setting.setClass("inkedmark-wide-text");
              setting.addText((text) =>
                text
                  .setPlaceholder("http://localhost:11434/v1")
                  .setValue(this.plugin.settings.llmBaseUrl)
                  .onChange(async (value) => {
                    this.plugin.settings.llmBaseUrl = value.trim();
                    // The two callouts below key their visibility off the URL.
                    if (requireApiVersion("1.13.0")) this.refreshDomState();
                    await this.plugin.saveSettings();
                  }),
              );
            },
          },
          {
            name: "",
            searchable: false,
            visible: () =>
              VENDORS[this.plugin.settings.llmVendor].userEndpoint &&
              endpointUrlInvalid(this.plugin.settings.llmBaseUrl),
            render: (setting) =>
              this.renderBlock(setting, (el) => buildCallout(el, URL_ERROR_CALLOUT)),
          },
          {
            name: "",
            searchable: false,
            visible: () => {
              const { llmVendor, llmBaseUrl } = this.plugin.settings;
              return (
                VENDORS[llmVendor].userEndpoint &&
                !endpointUrlInvalid(llmBaseUrl) &&
                isPlainHttpUrl(llmBaseUrl)
              );
            },
            render: (setting) =>
              this.renderBlock(setting, (el) => buildCallout(el, HTTP_WARNING_CALLOUT)),
          },
          {
            name: "Connect OpenRouter",
            desc:
              "One-click connect creates a user-scoped API key in your browser — no copy/paste. " +
              "You approve it on openrouter.ai; nothing is sent until you do.",
            visible: () => VENDORS[this.plugin.settings.llmVendor].oauthConnect,
            render: (setting) => {
              setting.addButton((button) =>
                button
                  .setButtonText(
                    this.plugin.settings.llmApiKey ? "Reconnect" : "Connect OpenRouter",
                  )
                  .setCta()
                  .onClick(() => void this.plugin.startOpenRouterConnect()),
              );
            },
          },
          {
            name: "Cloud AI model",
            desc:
              `Leave empty for the default (${DEFAULT_MODELS[settings.llmVendor]}). ` +
              "Any vision-capable model id works — pick a cheaper one (e.g. claude-haiku-4-5) " +
              "if cost matters more than accuracy.",
            control: {
              type: "text",
              key: "llmModel",
              placeholder: DEFAULT_MODELS[settings.llmVendor],
            },
          },
          {
            name: customKey ? "Endpoint API key" : "Cloud AI API key",
            aliases: ["token", "secret"],
            desc: customKey
              ? "Optional — most self-hosted servers don't need one. Kept separate from your " +
                "cloud vendor key and sent only to your configured endpoint."
              : "Your own key for the selected vendor. Stored locally in this vault's plugin data " +
                "and sent only to that vendor when you run recognition.",
            render: (setting) => {
              setting.addText(this.apiKeyText(customKey));
            },
          },
          {
            name: "Recognize automatically",
            desc:
              "Run recognition in the background about 30 seconds after you stop writing, " +
              "and only when the ink actually changed. Requires the one-time cloud consent " +
              "(run it manually once first).",
            aliases: ["auto recognition"],
            control: { type: "toggle", key: "autoRecognize" },
          },
        ],
      },
      {
        name: "On-device recognition (experimental)",
        desc:
          "Adds an offline recognizer (TrOCR) to the provider list. Your ink never leaves " +
          "the device, but the first run downloads the model from Hugging Face. " +
          "English handwriting only, and noticeably less accurate than Cloud AI — expect " +
          "rough output on cursive. Desktop only.",
        aliases: ["offline", "local OCR", "TrOCR"],
        visible: !Platform.isMobileApp,
        control: { type: "toggle", key: "experimentalTrocr" },
      },
      {
        name: "On-device model",
        desc:
          "Each model downloads once and runs locally. Fast is the quickest and least " +
          "accurate; Accurate is better but still below Cloud AI, and needs WebGPU " +
          "(a large one-time download).",
        visible: () => !Platform.isMobileApp && this.plugin.settings.experimentalTrocr,
        control: {
          type: "dropdown",
          key: "trocrModel",
          options: Object.fromEntries(
            Object.entries(TROCR_MODELS).map(([key, model]) => [key, model.label]),
          ),
        },
      },
      {
        type: "group",
        heading: "Input latency experiments",
        items: [
          {
            name: "Short-stroke preview scheduling",
            desc: "A/B arm. Hybrid draws the first 8 retained points immediately; frame draws every preview at most once per display frame. Reopen the ink note after changing.",
            aliases: ["latency", "A/B", "short stroke"],
            control: {
              type: "dropdown",
              key: "wetPreviewScheduling",
              options: {
                hybrid: "Hybrid: first 8 points immediately",
                frame: "Frame: all previews once per frame",
              },
            },
          },
          {
            name: "Pen input event source",
            desc: "Pointermove is the safe default on Huawei WebView. Raw remains experimental because some firmware emits non-contact coordinates near pen-up. Reopen the ink note after changing.",
            aliases: ["pointerrawupdate", "pointermove"],
            control: {
              type: "dropdown",
              key: "pointerInputMode",
              options: {
                pointermove: "Regular pointermove (safe)",
                raw: "Raw update (experimental)",
              },
            },
          },
          {
            name: "Bounded predicted ink",
            desc: "Preview-only browser/local prediction. Real input replaces it and predicted points are never saved.",
            aliases: ["prediction", "follow speed"],
            control: { type: "toggle", key: "predictedInk" },
          },
          {
            name: "Prediction distance",
            desc: "Maximum temporary extension in screen pixels. Turns, reversals and deceleration shorten it automatically.",
            aliases: ["prediction cap", "overshoot"],
            control: {
              type: "slider",
              key: "predictionDistancePx",
              min: MIN_PREDICTION_DISTANCE_PX,
              max: MAX_PREDICTION_DISTANCE_PX,
              step: 0.5,
            },
          },
          {
            name: "Ink save idle delay",
            desc: "Wait after the last edit before serialization. Closing, hiding or switching the note forces a save.",
            aliases: ["save debounce", "GC", "serialization"],
            control: {
              type: "slider",
              key: "saveDebounceMs",
              min: 500,
              max: 5000,
              step: 250,
            },
          },
        ],
      },
      {
        type: "group",
        heading: "Support and diagnostics",
        items: [
          {
            name: "Input debug overlay",
            desc:
              "Show raw pen/touch event data on the canvas — event sequence, coalesced counts, " +
              "timing gaps, and stroke totals. Useful when reporting missing or broken strokes.",
            aliases: ["diagnostics", "HUD", "troubleshooting"],
            control: { type: "toggle", key: "debugHud" },
          },
          {
            name: "Input Lab device model",
            desc: "Exact Huawei tablet model included in exported fixtures.",
            control: {
              type: "text",
              key: "inputLabDeviceModel",
              placeholder: "e.g. tablet model",
            },
          },
          {
            name: "Input Lab stylus",
            desc: "Exact M-Pencil generation included in exported fixtures.",
            control: {
              type: "text",
              key: "inputLabStylus",
              placeholder: "e.g. stylus model",
            },
          },
          {
            name: "Input Lab operating system",
            desc: "HarmonyOS version included in exported fixtures.",
            control: {
              type: "text",
              key: "inputLabOperatingSystem",
              placeholder: "e.g. HarmonyOS 4.2",
            },
          },
          {
            name: "Input Lab Obsidian version",
            desc: "Installed Obsidian version on the test tablet.",
            control: { type: "text", key: "inputLabObsidianVersion", placeholder: "e.g. 1.x.y" },
          },
          {
            name: "Input Lab WebView version",
            desc: "Android System WebView/Chromium version when known.",
            control: {
              type: "text",
              key: "inputLabWebViewVersion",
              placeholder: "e.g. Chromium 140.x",
            },
          },
          {
            name: "",
            searchable: false,
            render: (setting) => this.renderBlock(setting, buildSupportFooter),
          },
        ],
      },
    ];
  }

  override getControlValue(key: string): unknown {
    const settings = this.plugin.settings;
    switch (key) {
      case "defaultSize":
        return String(settings.defaultSize);
      case "highlighterAlpha":
        return Math.round(settings.highlighterAlpha * 100);
      case "customColors":
        return settings.customColors.join(", ");
      default:
        return settings[key as keyof InkedMarkSettings];
    }
  }

  override async setControlValue(key: string, value: unknown): Promise<void> {
    const settings = this.plugin.settings;
    switch (key) {
      case "defaultSize":
        settings.defaultSize = Number(value);
        break;
      case "highlighterAlpha":
        settings.highlighterAlpha = (value as number) / 100;
        break;
      case "customColors":
        settings.customColors = parseCustomColors(value as string);
        break;
      case "paperColor":
        settings.paperColor = normalizePageColor(value, "#ffffff");
        break;
      case "compactTabHeight":
        settings.compactTabHeight = normalizeCompactTabHeight(value);
        await this.plugin.saveSettings();
        this.plugin.refreshCompactInkChrome();
        return;
      case "compactViewHeaderHeight":
        settings.compactViewHeaderHeight = normalizeCompactViewHeaderHeight(value);
        await this.plugin.saveSettings();
        this.plugin.refreshCompactInkChrome();
        return;
      case "llmModel":
        settings.llmModel = (value as string).trim();
        break;
      case "llmVendor":
        settings.llmVendor = value as LlmVendor;
        // A model override belongs to the previous vendor. Clearing it makes
        // the newly selected vendor use its tested default model and profile.
        settings.llmModel = "";
        // A vendor change invalidates any in-flight OpenRouter connect so a
        // stale browser approval can't overwrite this choice later.
        this.plugin.cancelOpenRouterConnect();
        break;
      case "experimentalTrocr":
        settings.experimentalTrocr = value as boolean;
        if (!value && settings.recognitionProviderId === TROCR_PROVIDER_ID) {
          settings.recognitionProviderId = MANUAL_PROVIDER_ID;
        }
        break;
      case "debugHud":
        // Saves settings itself and propagates the overlay to open ink views.
        await this.plugin.setDebugHud(value as boolean);
        return;
      default:
        (settings as unknown as Record<string, unknown>)[key] = value;
        break;
    }
    await this.plugin.saveSettings();
    // These keys change which settings exist (dropdown options, vendor
    // sections, model defaults) — rebuild the definitions, like the
    // imperative path's renderLegacy() calls.
    if (
      requireApiVersion("1.13.0") &&
      (key === "recognitionProviderId" || key === "llmVendor" || key === "experimentalTrocr")
    ) {
      this.update();
    }
  }

  /** Replace a definition row with a full-width custom block (callout/footer). */
  private renderBlock(setting: Setting, build: (parent: HTMLElement) => unknown): void {
    setting.settingEl.empty();
    setting.settingEl.addClass("inkedmark-plain-row");
    build(setting.settingEl);
  }

  /** Password-style input bound to whichever API key slot the vendor uses. */
  private apiKeyText(customKey: boolean): (text: TextComponent) => void {
    return (text) => {
      text.inputEl.type = "password";
      text
        .setPlaceholder(customKey ? "(usually empty)" : "sk-…")
        .setValue(customKey ? this.plugin.settings.llmCustomApiKey : this.plugin.settings.llmApiKey)
        .onChange(async (value) => {
          if (customKey) {
            this.plugin.settings.llmCustomApiKey = value.trim();
          } else {
            this.plugin.settings.llmApiKey = value.trim();
            // Editing the key by hand invalidates any in-flight connect.
            this.plugin.cancelOpenRouterConnect();
          }
          await this.plugin.saveSettings();
        });
    };
  }

  // -------------------------------------------------------------------------
  // Imperative fallback, used only on Obsidian < 1.13 (where
  // getSettingDefinitions is not supported). Keep in sync with the
  // declarative definitions above.
  // -------------------------------------------------------------------------

  override display(): void {
    this.renderLegacy();
  }

  private renderLegacy(): void {
    const { containerEl } = this;
    containerEl.empty();

    if (Platform.isIosApp && Platform.isTablet) {
      buildCallout(containerEl, SCRIBBLE_CALLOUT);
    }

    new Setting(containerEl)
      .setName("Pressure sensitivity")
      .setDesc("Use pen pressure to vary stroke width (pen/stylus only).")
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.pressureEnabled).onChange(async (value) => {
          this.plugin.settings.pressureEnabled = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Desynchronized canvas")
      .setDesc(
        "Low-latency rendering hint. Turn off if ink looks corrupted on your device (historically flaky on iOS WebKit).",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.desynchronizedCanvas).onChange(async (value) => {
          this.plugin.settings.desynchronizedCanvas = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl).setName("Input latency experiments").setHeading();

    new Setting(containerEl)
      .setName("Short-stroke preview scheduling")
      .setDesc(
        "A/B arm. Hybrid draws the first 8 retained points immediately; frame draws every preview at most once per display frame. Reopen the ink note after changing.",
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("hybrid", "Hybrid: first 8 points immediately")
          .addOption("frame", "Frame: all previews once per frame")
          .setValue(this.plugin.settings.wetPreviewScheduling)
          .onChange(async (value) => {
            this.plugin.settings.wetPreviewScheduling = value === "frame" ? "frame" : "hybrid";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Pen input event source")
      .setDesc(
        "Pointermove is the safe cross-device default. Raw remains experimental because some Android firmware emits hover or non-contact coordinates near pen-up. Reopen the ink note after changing.",
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOption("pointermove", "Regular pointermove (safe)")
          .addOption("raw", "Raw update (experimental)")
          .setValue(this.plugin.settings.pointerInputMode)
          .onChange(async (value) => {
            this.plugin.settings.pointerInputMode = value === "pointermove" ? "pointermove" : "raw";
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Bounded predicted ink")
      .setDesc(
        "Preview-only browser/local prediction. Real input replaces it and predicted points are never saved.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.predictedInk).onChange(async (value) => {
          this.plugin.settings.predictedInk = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Prediction distance")
      .setDesc(
        "Maximum temporary extension in screen pixels. Turns, reversals and deceleration shorten it automatically.",
      )
      .addSlider((slider) =>
        slider
          .setLimits(MIN_PREDICTION_DISTANCE_PX, MAX_PREDICTION_DISTANCE_PX, 0.5)
          .setValue(this.plugin.settings.predictionDistancePx)
          .onChange(async (value) => {
            this.plugin.settings.predictionDistancePx = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Ink save idle delay")
      .setDesc(
        "Wait after the last edit before serialization. Closing, hiding or switching the note forces a save.",
      )
      .addSlider((slider) =>
        slider
          .setLimits(500, 5000, 250)
          .setValue(this.plugin.settings.saveDebounceMs)
          .onChange(async (value) => {
            this.plugin.settings.saveDebounceMs = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("inklayer tab bar height")
      .setDesc(
        "Obsidian tab-strip height while a handwriting page is active. Other views keep the theme default.",
      )
      .addSlider((slider) =>
        slider
          .setLimits(MIN_COMPACT_TAB_HEIGHT, MAX_COMPACT_TAB_HEIGHT, 1)
          .setValue(this.plugin.settings.compactTabHeight)
          .onChange(async (value) => {
            this.plugin.settings.compactTabHeight = normalizeCompactTabHeight(value);
            await this.plugin.saveSettings();
            this.plugin.refreshCompactInkChrome();
          }),
      );

    new Setting(containerEl)
      .setName("inklayer title bar height")
      .setDesc("Obsidian navigation/title-row height while a handwriting page is active.")
      .addSlider((slider) =>
        slider
          .setLimits(MIN_COMPACT_VIEW_HEADER_HEIGHT, MAX_COMPACT_VIEW_HEADER_HEIGHT, 1)
          .setValue(this.plugin.settings.compactViewHeaderHeight)
          .onChange(async (value) => {
            this.plugin.settings.compactViewHeaderHeight = normalizeCompactViewHeaderHeight(value);
            await this.plugin.saveSettings();
            this.plugin.refreshCompactInkChrome();
          }),
      );

    let paperWidthCallout: HTMLDivElement | null = null;
    new Setting(containerEl)
      .setName("Paper width")
      .setDesc(
        "Logical width for new paper rolls, in world pixels. Existing documents keep their stored width.",
      )
      .addText((text) =>
        text.setValue(String(this.plugin.settings.paperWidth)).onChange(async (value) => {
          const parsed = Number.parseInt(value, 10);
          const valid =
            Number.isFinite(parsed) && parsed >= MIN_PAPER_WIDTH && parsed <= MAX_PAPER_WIDTH;
          paperWidthCallout?.toggle(!valid);
          if (valid) {
            this.plugin.settings.paperWidth = parsed;
            await this.plugin.saveSettings();
          }
        }),
      );
    paperWidthCallout = buildCallout(containerEl, PAPER_WIDTH_CALLOUT);
    paperWidthCallout.toggle(false);

    new Setting(containerEl)
      .setName("Eraser diameter")
      .setDesc("Default eraser footprint in screen pixels.")
      .addSlider((slider) =>
        slider
          .setLimits(8, 128, 1)
          .setValue(this.plugin.settings.eraserSize)
          .onChange(async (value) => {
            this.plugin.settings.eraserSize = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Default page background")
      .setDesc(
        "Initial paper for new handwriting documents. Each document then stores and locks its own paper geometry.",
      )
      .addDropdown((dropdown) =>
        dropdown
          .addOptions({ plain: "Plain", ruled: "Ruled", grid: "Grid" })
          .setValue(this.plugin.settings.paperTemplate)
          .onChange(async (value) => {
            this.plugin.settings.paperTemplate = value as PageTemplate;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Default page line spacing")
      .setDesc("Initial ruled/grid spacing for new documents, in world-space logical pixels.")
      .addSlider((slider) =>
        slider
          .setLimits(MIN_PAGE_TEMPLATE_SPACING, MAX_PAGE_TEMPLATE_SPACING, 2)
          .setValue(this.plugin.settings.paperTemplateSpacing)
          .onChange(async (value) => {
            this.plugin.settings.paperTemplateSpacing = value;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Default paper color")
      .setDesc(
        "Initial paper color for new handwriting documents. Existing documents keep their own stored color.",
      )
      .addDropdown((dropdown) => {
        for (const [color, label] of Object.entries(PAPER_COLOR_PRESETS)) {
          dropdown.addOption(color, label);
        }
        const current = normalizePageColor(this.plugin.settings.paperColor, "#ffffff");
        dropdown
          .setValue(current in PAPER_COLOR_PRESETS ? current : "#ffffff")
          .onChange(async (value) => {
            this.plugin.settings.paperColor = normalizePageColor(value, "#ffffff");
            await this.plugin.saveSettings();
          });
      });

    new Setting(containerEl)
      .setName("Default ink color")
      .setDesc("Color selected when a new ink note opens.")
      .addColorPicker((picker) =>
        picker.setValue(this.plugin.settings.defaultColor).onChange(async (value) => {
          this.plugin.settings.defaultColor = value;
          await this.plugin.saveSettings();
        }),
      );

    new Setting(containerEl)
      .setName("Default tool")
      .setDesc("Tool selected when an ink note opens.")
      .addDropdown((dropdown) => {
        for (const [id, label] of Object.entries(TOOL_LABELS)) dropdown.addOption(id, label);
        dropdown.setValue(this.plugin.settings.defaultTool).onChange(async (value) => {
          this.plugin.settings.defaultTool = value as ToolId;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Default stroke size")
      .setDesc("Stroke thickness selected when an ink note opens.")
      .addDropdown((dropdown) => {
        for (const size of SIZES) dropdown.addOption(String(size), String(size));
        dropdown.setValue(String(this.plugin.settings.defaultSize)).onChange(async (value) => {
          this.plugin.settings.defaultSize = Number(value);
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName("Highlighter opacity")
      .setDesc("Transparency of highlighter strokes.")
      .addSlider((slider) =>
        slider
          .setLimits(10, 100, 5)
          .setValue(Math.round(this.plugin.settings.highlighterAlpha * 100))
          .onChange(async (value) => {
            this.plugin.settings.highlighterAlpha = value / 100;
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Custom colors")
      .setDesc("Extra palette swatches, as comma-separated hex (e.g. #ff8800, #00ccaa).")
      .addText((text) =>
        text
          .setPlaceholder("#ff8800, #00ccaa")
          .setValue(this.plugin.settings.customColors.join(", "))
          .onChange(async (value) => {
            this.plugin.settings.customColors = parseCustomColors(value);
            await this.plugin.saveSettings();
          }),
      );

    new Setting(containerEl)
      .setName("Handwriting recognition")
      .setDesc(
        "Provider that turns strokes into searchable text. Manual = you type the transcription; " +
          "Cloud AI sends an image of the ink to a vision model using your own API key.",
      )
      .addDropdown((dropdown) => {
        for (const id of this.plugin.providers.keys()) {
          if (
            id === TROCR_PROVIDER_ID &&
            (!this.plugin.settings.experimentalTrocr || Platform.isMobileApp)
          )
            continue;
          dropdown.addOption(id, providerLabel(id));
        }
        dropdown.setValue(this.plugin.settings.recognitionProviderId).onChange(async (value) => {
          this.plugin.settings.recognitionProviderId = value;
          await this.plugin.saveSettings();
          this.renderLegacy(); // re-render so the Cloud AI fields appear/disappear
        });
      });

    if (this.plugin.settings.recognitionProviderId === LLM_PROVIDER_ID) {
      new Setting(containerEl)
        .setName("Cloud AI vendor")
        .setDesc("Service that receives recognition requests — bring your own API key.")
        .addDropdown((dropdown) => {
          for (const [id, label] of Object.entries(VENDOR_LABELS)) dropdown.addOption(id, label);
          dropdown.setValue(this.plugin.settings.llmVendor).onChange(async (value) => {
            this.plugin.settings.llmVendor = value as LlmVendor;
            // Do not carry an incompatible model id across vendors.
            this.plugin.settings.llmModel = "";
            // A vendor change invalidates any in-flight OpenRouter connect so a
            // stale browser approval can't overwrite this choice later.
            this.plugin.cancelOpenRouterConnect();
            await this.plugin.saveSettings();
            this.renderLegacy(); // refresh the model placeholder
          });
        });

      if (VENDORS[this.plugin.settings.llmVendor].userEndpoint) {
        let urlError: HTMLDivElement | null = null;
        let httpWarning: HTMLDivElement | null = null;
        const refreshEndpointCallouts = () => {
          const url = this.plugin.settings.llmBaseUrl;
          const invalid = endpointUrlInvalid(url);
          urlError?.toggle(invalid);
          httpWarning?.toggle(!invalid && isPlainHttpUrl(url));
        };
        new Setting(containerEl)
          .setName("Endpoint URL")
          .setClass("inkedmark-wide-text")
          .setDesc(
            "OpenAI-compatible base URL, including /v1 where the server uses one — " +
              "works with Ollama, LM Studio, llama.cpp, vLLM, LocalAI. See SELF_HOSTING.md " +
              "in the plugin repository for setup guides.",
          )
          .addText((text) =>
            text
              .setPlaceholder("http://localhost:11434/v1")
              .setValue(this.plugin.settings.llmBaseUrl)
              .onChange(async (value) => {
                this.plugin.settings.llmBaseUrl = value.trim();
                refreshEndpointCallouts();
                await this.plugin.saveSettings();
              }),
          );
        urlError = buildCallout(containerEl, URL_ERROR_CALLOUT);
        httpWarning = buildCallout(containerEl, HTTP_WARNING_CALLOUT);
        refreshEndpointCallouts();
      }

      if (VENDORS[this.plugin.settings.llmVendor].oauthConnect) {
        new Setting(containerEl)
          .setName("Connect OpenRouter")
          .setDesc(
            "One-click connect creates a user-scoped API key in your browser — no copy/paste. " +
              "You approve it on openrouter.ai; nothing is sent until you do.",
          )
          .addButton((button) =>
            button
              .setButtonText(this.plugin.settings.llmApiKey ? "Reconnect" : "Connect OpenRouter")
              .setCta()
              .onClick(() => void this.plugin.startOpenRouterConnect()),
          );
      }

      new Setting(containerEl)
        .setName("Cloud AI model")
        .setDesc(
          `Leave empty for the default (${DEFAULT_MODELS[this.plugin.settings.llmVendor]}). ` +
            "Any vision-capable model id works — pick a cheaper one (e.g. claude-haiku-4-5) " +
            "if cost matters more than accuracy.",
        )
        .addText((text) =>
          text
            .setPlaceholder(DEFAULT_MODELS[this.plugin.settings.llmVendor])
            .setValue(this.plugin.settings.llmModel)
            .onChange(async (value) => {
              this.plugin.settings.llmModel = value.trim();
              await this.plugin.saveSettings();
            }),
        );

      // The custom endpoint has its own key slot so a cloud vendor secret is
      // never sent to an arbitrary user-configured URL.
      const customKey = VENDORS[this.plugin.settings.llmVendor].userEndpoint;
      new Setting(containerEl)
        .setName(customKey ? "Endpoint API key" : "Cloud AI API key")
        .setDesc(
          customKey
            ? "Optional — most self-hosted servers don't need one. Kept separate from your " +
                "cloud vendor key and sent only to your configured endpoint."
            : "Your own key for the selected vendor. Stored locally in this vault's plugin data " +
                "and sent only to that vendor when you run recognition.",
        )
        .addText(this.apiKeyText(customKey));

      new Setting(containerEl)
        .setName("Recognize automatically")
        .setDesc(
          "Run recognition in the background about 30 seconds after you stop writing, " +
            "and only when the ink actually changed. Requires the one-time cloud consent " +
            "(run it manually once first).",
        )
        .addToggle((toggle) =>
          toggle.setValue(this.plugin.settings.autoRecognize).onChange(async (value) => {
            this.plugin.settings.autoRecognize = value;
            await this.plugin.saveSettings();
          }),
        );
    }

    if (!Platform.isMobileApp) this.displayTrocrSettings(containerEl);

    new Setting(containerEl).setName("Support and diagnostics").setHeading();

    new Setting(containerEl)
      .setName("Input debug overlay")
      .setDesc(
        "Show raw pen/touch event data on the canvas — event sequence, coalesced counts, " +
          "timing gaps, and stroke totals. Useful when reporting missing or broken strokes.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.debugHud).onChange(async (value) => {
          await this.plugin.setDebugHud(value);
        }),
      );

    for (const [key, name, desc, placeholder] of [
      [
        "inputLabDeviceModel",
        "Input Lab device model",
        "Exact tablet model included in exported fixtures.",
        "e.g. tablet model",
      ],
      [
        "inputLabStylus",
        "Input Lab stylus",
        "Exact stylus model included in exported fixtures.",
        "e.g. stylus model",
      ],
      [
        "inputLabOperatingSystem",
        "Input Lab operating system",
        "Android or HarmonyOS version included in exported fixtures.",
        "e.g. Android 15",
      ],
      [
        "inputLabObsidianVersion",
        "Input Lab Obsidian version",
        "Installed Obsidian version on the test tablet.",
        "e.g. 1.x.y",
      ],
      [
        "inputLabWebViewVersion",
        "Input Lab WebView version",
        "Android System WebView/Chromium version when known.",
        "e.g. Chromium 140.x",
      ],
    ] as const) {
      new Setting(containerEl)
        .setName(name)
        .setDesc(desc)
        .addText((text) =>
          text
            .setPlaceholder(placeholder)
            .setValue(this.plugin.settings[key])
            .onChange(async (value) => {
              this.plugin.settings[key] = value.trim();
              await this.plugin.saveSettings();
            }),
        );
    }

    buildSupportFooter(containerEl);
  }

  /** On-device recognition settings (desktop only; mobile webviews can't run the models). */
  private displayTrocrSettings(containerEl: HTMLElement): void {
    new Setting(containerEl)
      .setName("On-device recognition (experimental)")
      .setDesc(
        "Adds an offline recognizer (TrOCR) to the provider list. Your ink never leaves " +
          "the device, but the first run downloads the model from Hugging Face. " +
          "English handwriting only, and noticeably less accurate than Cloud AI — expect " +
          "rough output on cursive. Desktop only.",
      )
      .addToggle((toggle) =>
        toggle.setValue(this.plugin.settings.experimentalTrocr).onChange(async (value) => {
          this.plugin.settings.experimentalTrocr = value;
          if (!value && this.plugin.settings.recognitionProviderId === TROCR_PROVIDER_ID) {
            this.plugin.settings.recognitionProviderId = MANUAL_PROVIDER_ID;
          }
          await this.plugin.saveSettings();
          this.renderLegacy();
        }),
      );

    if (this.plugin.settings.experimentalTrocr) {
      new Setting(containerEl)
        .setName("On-device model")
        .setDesc(
          "Each model downloads once and runs locally. Fast is the quickest and least " +
            "accurate; Accurate is better but still below Cloud AI, and needs WebGPU " +
            "(a large one-time download).",
        )
        .addDropdown((dropdown) => {
          for (const [key, model] of Object.entries(TROCR_MODELS)) {
            dropdown.addOption(key, model.label);
          }
          dropdown.setValue(this.plugin.settings.trocrModel).onChange(async (value) => {
            this.plugin.settings.trocrModel = value as TrocrSize;
            await this.plugin.saveSettings();
          });
        });
    }
  }
}
