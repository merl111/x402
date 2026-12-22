import { describe, expect, it } from "vitest";
import { errored, finalize, toMarkdown, undecidedLabels, type CheckResult, type Finding } from "../src/lib/report.ts";

const failed: Finding = { severity: "review", code: "apidiff-failed", location: "go@head", message: "syntax error" };
const removed: Finding = { severity: "breaking", code: "incompatible", location: "x", message: "removed" };
const api = (findings: Finding[]) => finalize("api-go", "API: Go (apidiff)", findings, "api-breaking");
const md = (results: CheckResult[]) => toMarkdown({ base: "a", head: "b", baseSha: "1".repeat(40), headSha: "2".repeat(40), changedFiles: 1, labels: [], results });

describe("checks that could not run", () => {
  it("are incomplete, not ok", () => {
    expect(api([]).status).toBe("ok");
    expect(api([failed]).status).toBe("incomplete");
    expect(api([failed, removed]).status).toBe("flagged");
  });
  it("are named at the top of the report", () => {
    expect(md([api([failed])])).toMatch(/Could not run completely:\*\* API: Go/);
    expect(md([api([failed, removed])])).toMatch(/Could not run completely/);
    expect(md([api([])])).not.toMatch(/Could not run completely/);
  });
  it("leave their label undecided unless it is set", () => {
    expect(undecidedLabels([api([failed])])).toEqual(["api-breaking"]);
    expect(undecidedLabels([api([failed, removed])])).toEqual([]);
    expect(undecidedLabels([errored("wire", "Wire", "boom")])).toEqual(["spec-drift", "wire-breaking"]);
    expect(undecidedLabels([api([])])).toEqual([]);
  });
});

it("the report uses words for the status, no icons", () => {
  const r = md([api([]), api([failed]), api([removed]), errored("wire", "Wire", "boom")]);
  expect(r).toMatch(/\| ok \|[^]*\| incomplete \|[^]*\| flagged \|[^]*\| error \|/);
  expect(r).not.toMatch(/\p{Extended_Pictographic}/u);
});
