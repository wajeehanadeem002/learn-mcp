/**
 * embed() inside the real Workers runtime. The test config sets EMBEDDINGS to
 * "test" and turns remote bindings off, so these run with no network and no
 * Cloudflare login, and must get the stand-in's vectors, never bge-m3's.
 */
import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { DIMENSIONS, embed, TEST_MODEL } from "../src/embeddings";
import { testEmbed } from "../src/embeddings/test-embedder";

describe("embed() in the Worker", () => {
  it("uses the offline stand-in in tests, chosen by the EMBEDDINGS variable", async () => {
    expect(env.EMBEDDINGS).toBe("test");
    const texts = ["Can I give a new customer 15% off?", "Refund for an opened box"];
    const { model, vectors } = await embed(texts);
    expect(model).toBe(TEST_MODEL);
    expect(vectors).toEqual(texts.map(testEmbed));
    expect(vectors.every((v) => v.length === DIMENSIONS)).toBe(true);
  });

  it("refuses blank input before reaching any model", async () => {
    await expect(embed([" "])).rejects.toThrow(/blank/);
    await expect(embed([])).rejects.toThrow(/empty/);
  });
});
