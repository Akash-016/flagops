import { describe, expect, it } from "vitest";
import { parseSwitch } from "./inputs.js";

describe("switch inputs", () => {
  it("accepts true and false in any case, and falls back when empty", () => {
    for (const v of ["false", "False", "FALSE", " false "]) expect(parseSwitch("allow-production", v, true)).toBe(false);
    for (const v of ["true", "True", "TRUE"]) expect(parseSwitch("allow-production", v, false)).toBe(true);
    expect(parseSwitch("allow-production", "", true)).toBe(true);
    expect(parseSwitch("latest-only", "  ", false)).toBe(false);
  });

  it("rejects anything else, so a typo can't turn a safety check off", () => {
    for (const v of ["no", "0", "off", "yes", "1", "flase"]) {
      expect(() => parseSwitch("allow-production", v, true)).toThrow(/allow-production must be true or false/);
    }
  });
});
