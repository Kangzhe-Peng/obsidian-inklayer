import { readFile } from "node:fs/promises";
import { describe, expect, it } from "vitest";
import {
  buildLlmRequest,
  buildRecognitionPrompt,
  extractLlmText,
} from "../../src/recognition/llm-request";

const apiKey = process.env.SILICONFLOW_API_KEY?.trim();
const imagePath = process.env.SILICONFLOW_TEST_IMAGE?.trim();
const liveIt = apiKey && imagePath ? it : it.skip;

describe("SiliconFlow live recognition", () => {
  liveIt(
    "returns a faithful Kimi transcription with reasoning disabled",
    async () => {
      const imageBase64 = (await readFile(imagePath!)).toString("base64");
      const request = buildLlmRequest({
        vendor: "siliconflow",
        model: "moonshotai/Kimi-K2.5",
        apiKey: apiKey!,
        imageBase64,
        prompt: buildRecognitionPrompt("math", "zh-CN"),
      });

      const response = await fetch(request.url, {
        method: "POST",
        headers: request.headers,
        body: JSON.stringify(request.body),
      });
      const json = (await response.json()) as {
        usage?: { completion_tokens_details?: { reasoning_tokens?: number } };
        error?: unknown;
      };

      expect(response.ok, JSON.stringify(json.error ?? json)).toBe(true);
      const text = extractLlmText("siliconflow", json);
      expect(text).toContain("## Faithful transcription");
      expect(text).toContain("## Visual uncertainties");
      expect(text.length).toBeGreaterThan(100);
      expect(json.usage?.completion_tokens_details?.reasoning_tokens ?? 0).toBe(0);
    },
    120_000,
  );
});
