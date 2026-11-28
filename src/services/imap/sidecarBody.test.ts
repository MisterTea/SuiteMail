import { describe, it, expect } from "vitest";
import { extractSidecarBodyText, isSidecarEmailSubject } from "./sidecarBody";

describe("sidecarBody", () => {
  it("returns plain text bodies untouched", () => {
    const json = '{"version":1,"settings":{"theme":"dark"}}';
    expect(extractSidecarBodyText(json, null)).toBe(json);
  });

  it("unwraps HTML-wrapped JSON from Proton Bridge", () => {
    const html = '<html><body><p>{&quot;version&quot;:1,&quot;isFiltered&quot;:true}</p></body></html>';
    const extracted = extractSidecarBodyText(null, html);
    expect(JSON.parse(extracted)).toEqual({ version: 1, isFiltered: true });
  });

  it("unwraps HTML-wrapped JSONL metadata ledger entries", () => {
    const html =
      '<html><body><div>{&quot;id&quot;:&quot;1&quot;,&quot;action&quot;:&quot;set_filtered&quot;}<br/>{&quot;id&quot;:&quot;2&quot;,&quot;action&quot;:&quot;set_labels&quot;}</div></body></html>';
    const lines = extractSidecarBodyText(null, html)
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    expect(lines).toHaveLength(2);
    expect(JSON.parse(lines[0]!)).toEqual({ id: "1", action: "set_filtered" });
    expect(JSON.parse(lines[1]!)).toEqual({ id: "2", action: "set_labels" });
  });

  it("identifies sidecar email subjects", () => {
    expect(isSidecarEmailSubject("SuperMail-Settings: general")).toBe(true);
    expect(isSidecarEmailSubject("SuperMail-Personal-Metadata: thread-1")).toBe(true);
    expect(isSidecarEmailSubject("SuperMail-Metadata-Ledger: thread-1")).toBe(true);
    expect(isSidecarEmailSubject("Regular email subject")).toBe(false);
    expect(isSidecarEmailSubject(null)).toBe(false);
  });
});
