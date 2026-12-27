import { describe, expect, it } from "vitest";
import { forwardOptions, originFormPath } from "./origin-form.js";

describe("core-live forwarders accept only origin-form targets (trust alerts #3, #4)", () => {
  it("keeps an origin-form path with its query", () => {
    expect(originFormPath("/v1/events?x=1")).toBe("/v1/events?x=1");
    expect(originFormPath(undefined)).toBe("/");
  });

  it.each(["http://evil.example/x", "https://evil.example/", "//evil.example/x", "/\\evil.example/x", "evil.example/x", "*", "/a b"])(
    "refuses %j, which new URL(target, base) would send to another host or is not a path",
    (target) => {
      expect(originFormPath(target)).toBeNull();
    },
  );

  it("takes host and port from the fixed upstream only", () => {
    const options = forwardOptions("http://127.0.0.1:4100", "/v1/me", { method: "POST", headers: { host: "evil.example" } });
    expect(options).toMatchObject({ protocol: "http:", hostname: "127.0.0.1", port: "4100", path: "/v1/me", method: "POST" });
  });

  it("refuses a non-http upstream", () => {
    expect(() => forwardOptions("https://127.0.0.1:1", "/", {})).toThrow(/must be http/);
  });
});
