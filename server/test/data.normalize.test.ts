import { describe, expect, it } from "vitest";

import { normalizeEmail, phoneKey } from "../src/data/normalize";

describe("normalizeEmail", () => {
  it("trims and lower-cases a well-formed address", () => {
    expect(normalizeEmail("  Distributor@Example.COM  ")).toBe("distributor@example.com");
  });

  it("rejects a malformed address", () => {
    expect(normalizeEmail("not-an-email")).toBeNull();
    expect(normalizeEmail("")).toBeNull();
  });
});

describe("phoneKey", () => {
  it("keeps only the last 10 digits, regardless of formatting", () => {
    expect(phoneKey("+91 98765-43210")).toBe("9876543210");
    expect(phoneKey("09876543210")).toBe("9876543210");
    expect(phoneKey("9876543210")).toBe("9876543210");
  });

  it("is null when fewer than 10 digits remain", () => {
    expect(phoneKey("12345")).toBeNull();
    expect(phoneKey("abc")).toBeNull();
  });
});
