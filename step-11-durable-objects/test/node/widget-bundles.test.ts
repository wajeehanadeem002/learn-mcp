import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { WIDGET_MAX_BYTES, WIDGET_NAMES, externalReferences } from "../../widgets/names.ts";

/**
 * The built widgets (npm run build:widgets, which npm test runs first) and
 * their source. These run in Node: they read files, which workerd can't.
 */
const WIDGETS_DIR = join(import.meta.dirname, "..", "..", "widgets");

describe("the built widgets", () => {
  it.each(WIDGET_NAMES.map((n) => [n]))("%s is one self-contained page within the size budget", async (name) => {
    const html = await readFile(join(WIDGETS_DIR, "dist", name, "index.html"), "utf8");
    expect(externalReferences(html)).toEqual([]);
    expect(Buffer.byteLength(html)).toBeLessThanOrEqual(WIDGET_MAX_BYTES);
    expect(html).toMatch(/<script type="module"[^>]*>/); // the code is inlined, not linked
  });
});

describe("externalReferences", () => {
  it("finds tags that would fetch from elsewhere, and ignores inlined data and URLs in code", () => {
    expect(externalReferences('<script type="module" src="https://cdn.example/app.js"></script>')).toHaveLength(1);
    expect(externalReferences('<link rel="stylesheet" href="/style.css">')).toHaveLength(1);
    expect(externalReferences('<img src="https://example.com/x.png">')).toHaveLength(1);
    expect(externalReferences('<img src="data:image/png;base64,AAAA">')).toEqual([]);
    expect(externalReferences('<script>const help = "https://react.dev/errors/1";</script>')).toEqual([]);
  });
});

describe("the widget source", () => {
  it("never renders text as HTML, so a customer name can't run code (book lesson 20.7)", async () => {
    const files = (await readdir(WIDGETS_DIR, { recursive: true })).filter(
      (f) => /\.(ts|tsx)$/.test(f) && !f.startsWith("dist"),
    );
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const source = await readFile(join(WIDGETS_DIR, file), "utf8");
      expect(source, file).not.toMatch(/dangerouslySetInnerHTML|\.innerHTML\s*=|insertAdjacentHTML|document\.write/);
    }
  });

  it("uses only the standard MCP Apps API, nothing specific to one client", async () => {
    const files = (await readdir(WIDGETS_DIR, { recursive: true })).filter((f) => /\.(ts|tsx)$/.test(f) && !f.startsWith("dist"));
    for (const file of files) {
      const source = await readFile(join(WIDGETS_DIR, file), "utf8");
      expect(source, file).not.toMatch(/window\.openai|openai\/|window\.claude/);
    }
  });
});
