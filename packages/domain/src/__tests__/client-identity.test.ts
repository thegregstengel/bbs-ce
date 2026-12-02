/**
 * Client identity (#497): the header grammar round-trips, every odd value is
 * served AND recorded (never thrown), and nothing client-controlled reaches a
 * label unsanitized or uncapped.
 */
import { describe, expect, it } from "vitest";
import {
  CLIENT_LABEL_MAX_CHARS,
  formatClientHeader,
  normalizeBuildSha,
  parseClientHeader,
  resolveClientLabel,
} from "../client-identity.js";

describe("formatClientHeader", () => {
  it("formats the official client's value and round-trips through the parser", () => {
    const v = formatClientHeader({ platform: "android", version: "2.11.0", buildSha: "3E15443ABCDEF0123" });
    expect(v).toBe("android/2.11.0/3e15443");
    expect(parseClientHeader(v)).toEqual({ platform: "android", version: "2.11.0", buildSha: "3e15443" });
  });

  it("coerces odd runtime inputs into the grammar (dev builds, unknown platforms)", () => {
    expect(formatClientHeader({ platform: "windows", version: undefined, buildSha: undefined })).toBe("web/0.0.0/dev");
    expect(formatClientHeader({ platform: "web", version: "2.11", buildSha: "not-a-sha" })).toBe("web/0.0.0/dev");
    expect(normalizeBuildSha("  ")).toBe("dev");
  });
});

describe("resolveClientLabel", () => {
  it("absence = undeclared, keyed by UA family (every Play build 2.6.0-2.10.1)", () => {
    expect(resolveClientLabel(undefined, "android-okhttp")).toEqual({ label: "undeclared:android-okhttp", version: null, declared: false });
    expect(resolveClientLabel("", "browser").label).toBe("undeclared:browser");
    expect(resolveClientLabel(null, "other").label).toBe("undeclared:other");
  });

  it("declared + matching UA family = the bare declaration", () => {
    expect(resolveClientLabel("android/2.11.0/3e15443", "android-okhttp")).toEqual({ label: "android/2.11.0/3e15443", version: "2.11.0", declared: true });
    expect(resolveClientLabel("web/2.11.0/dev", "browser").label).toBe("web/2.11.0/dev");
    expect(resolveClientLabel(["ios/2.11.0/abcdef1", "x"], "other").label).toBe("ios/2.11.0/abcdef1");
  });

  it("declared but the UA disagrees = flagged, not rejected", () => {
    expect(resolveClientLabel("android/2.11.0/3e15443", "other").label).toBe("android/2.11.0/3e15443~ua:other");
    expect(resolveClientLabel("web/2.11.0/3e15443", "android-okhttp").label).toBe("web/2.11.0/3e15443~ua:android-okhttp");
  });

  it("malformed values are sanitized, prefixed and capped", () => {
    const r = resolveClientLabel("my bot <script>alert(1)</script>; DROP TABLE", "other");
    expect(r.declared).toBe(false);
    expect(r.version).toBeNull();
    expect(r.label.startsWith("malformed:")).toBe(true);
    expect(r.label).toMatch(/^[A-Za-z0-9._/:~+-]+$/);
    const huge = resolveClientLabel("a".repeat(10_000), "browser");
    expect(huge.label.length).toBeLessThanOrEqual(CLIENT_LABEL_MAX_CHARS);
    expect(resolveClientLabel("android/2.11.0", "android-okhttp").label).toBe("malformed:android/2.11.0");
    expect(resolveClientLabel("Android/2.11.0/3e15443", "android-okhttp").label).toBe("malformed:Android/2.11.0/3e15443");
  });

  it("every label stays inside the charset and the cap", () => {
    const inputs = [undefined, "", "web/1.2.3/abcdef1", "\u{1F4A5}".repeat(200), "web/999.999.9999/abcdef123456", "x/y/z", "\u0000\n\r"];
    for (const input of inputs) {
      for (const fam of ["android-okhttp", "browser", "other"] as const) {
        const { label } = resolveClientLabel(input, fam);
        expect(label.length).toBeLessThanOrEqual(CLIENT_LABEL_MAX_CHARS);
        expect(label).toMatch(/^[A-Za-z0-9._/:~+-]+$/);
      }
    }
  });
});
