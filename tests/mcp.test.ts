import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, it } from "node:test";

const manifest = (specifier: string): Record<string, unknown> =>
  JSON.parse(readFileSync(new URL(import.meta.resolve(specifier)), "utf8")) as Record<string, unknown>;

const durable = manifest("@earendil-works/pi-durable/package.json");
const exports = Object.keys((durable.exports ?? {}) as Record<string, unknown>);
const dependencies = Object.keys((durable.dependencies ?? {}) as Record<string, unknown>);

describe("the MCP extension point", () => {
  it("does not exist in pi-durable, so Tether waits for upstream instead of shipping a bridge", () => {
    assert.equal(
      exports.some((name) => /mcp/i.test(name)),
      false,
      "pi-durable now ships an MCP extension point; docs/mcp-report.md must be rewritten and the bridge built on it",
    );
    assert.equal(
      dependencies.some((name) => /mcp/i.test(name)),
      false,
      "pi-durable now depends on pi-mcp; docs/mcp-report.md must be rewritten and the bridge built on it",
    );
  });

  it("has no MCP client in Tether, so nothing can call a server by accident", () => {
    const tether = manifest("../package.json");
    const tetherDependencies = Object.keys((tether.dependencies ?? {}) as Record<string, unknown>);
    assert.equal(
      tetherDependencies.some((name) => /mcp/i.test(name)),
      false,
      "Tether now depends on an MCP package; docs/mcp-report.md must be rewritten",
    );
  });

  it("keeps the report the ticket asks for next to the code", () => {
    const report = readFileSync(new URL("../docs/mcp-report.md", import.meta.url), "utf8");
    assert.ok(report.trim().length > 0, "docs/mcp-report.md is empty; the ticket asks for a report, not silence");
    assert.equal(
      /\b(?:https?:\/\/)?(?:localhost|127\.0\.0\.1)\b/.test(report),
      false,
      "docs/mcp-report.md names a host; the report must not point at a particular host",
    );
  });
});
