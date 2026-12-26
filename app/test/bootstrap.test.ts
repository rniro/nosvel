import { describe, it, expect } from "vitest";
import { loadBotIcon } from "../src/bootstrap.js";

describe("bootstrap", () => {
  it("loads the SimpleX bot icon as a data URL", () => {
    const icon = loadBotIcon();
    expect(icon?.startsWith("data:image/png;base64,")).toBe(true);
  });
});