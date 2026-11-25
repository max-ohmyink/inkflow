import { describe, expect, it } from "vitest";
import {
  VARIATION_COUNT,
  parseCatalogFilters,
} from "../shared/catalog-filters";
import {
  ARTWORKS_PER_IMAGE,
  compileAiFallbackGenerationPrompt,
} from "../server/stencils/aiFallback";

const prompt = compileAiFallbackGenerationPrompt({
  concept: "a fox",
  style: "fine_line",
  filters: {
    category: "all",
    artStyle: "fine_line",
    colorMix: "any",
  },
});

describe("variation count", () => {
  it("is fixed at 2 and is not part of the filters", () => {
    expect(VARIATION_COUNT).toBe(2);
    expect(parseCatalogFilters({})).not.toHaveProperty("variations");
    expect(parseCatalogFilters({ variations: 3 })).not.toHaveProperty(
      "variations",
    );
  });
});

describe("variation prompts", () => {
  it("always draws one 2x2 sheet", () => {
    expect(ARTWORKS_PER_IMAGE).toBe(4);
    expect(prompt).toContain(
      "Create 4 distinct tattoo design variations of a fox.",
    );
    expect(prompt).toContain("Exactly 4 separate artworks in equal 2x2");
  });

  it("tells the model every variation must differ, including no mirrored copies", () => {
    expect(prompt).toContain(
      "Variety: every variation must be clearly different",
    );
    expect(prompt).toContain(
      "never show the same design flipped, mirrored or facing the other way",
    );
  });
});
