import { describe, expect, it } from "vitest";
import { PdfDocumentController } from "../../src/pdf/pdf-controller";

/** Build a tiny valid PDF without a fixture file so the test owns both page boxes. */
function mixedPagePdf(): Uint8Array {
  const objects = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R 4 0 R] /Count 2 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 500] /Resources << >> /Contents 5 0 R >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 800 400] /Rotate 90 /Resources << >> /Contents 5 0 R >>",
    "<< /Length 0 >>\nstream\n\nendstream",
  ];
  let body = "%PDF-1.4\n";
  const offsets = [0];
  objects.forEach((object, index) => {
    offsets.push(body.length);
    body += `${index + 1} 0 obj\n${object}\nendobj\n`;
  });
  const xrefOffset = body.length;
  body += `xref\n0 ${objects.length + 1}\n`;
  body += "0000000000 65535 f \n";
  body += offsets
    .slice(1)
    .map((offset) => `${String(offset).padStart(10, "0")} 00000 n \n`)
    .join("");
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\n`;
  body += `startxref\n${xrefOffset}\n%%EOF\n`;
  return new TextEncoder().encode(body);
}

describe("PDF controller metadata", () => {
  it("reads every page viewport independently, including rotation", async () => {
    const bytes = mixedPagePdf();
    const app = {
      vault: {
        readBinary: async () =>
          bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
      },
    };
    const controller = await PdfDocumentController.open(
      app as never,
      { path: "Books/mixed-pages.pdf" } as never,
    );
    try {
      expect(controller.source.path).toBe("Books/mixed-pages.pdf");
      expect(controller.source.pages).toHaveLength(2);
      expect(controller.source.pages[0]).toMatchObject({
        index: 0,
        width: 300,
        height: 500,
        rotation: 0,
      });
      expect(controller.source.pages[1]).toMatchObject({
        index: 1,
        width: 400,
        height: 800,
        rotation: 90,
      });
    } finally {
      controller.destroy();
    }
  });
});
