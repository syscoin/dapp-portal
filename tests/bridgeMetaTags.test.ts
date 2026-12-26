import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { it } from "vitest";

import { bridge } from "../data/meta";

it("replaces bridge metadata on all three generated pages without changing unrelated markup", () => {
  const cwd = mkdtempSync(join(tmpdir(), "bridge-meta-"));
  const pages = ["index.html", "bridge/index.html", "bridge/withdraw/index.html"].map((page) =>
    join(cwd, "dist", page)
  );
  const html = `<!DOCTYPE html><html><head><title>Portal</title>
<meta name="apple-mobile-web-app-title" content="Portal">
<meta content="Portal" property="og:title">
<meta property="og:site_name">
<meta name="description" content="Original">
<meta property="og:description" content="Original">
<meta name="twitter:title" content="Unchanged">
</head><body><svg viewBox="0 0 1 1"><path d="M0 1"></path></svg></body></html>`;
  const expected = html
    .replaceAll("Portal", bridge.title)
    .replace(/property="og:site_name"/, `property="og:site_name" content="${bridge.title}"`)
    .replaceAll("Original", bridge.description);

  try {
    for (const page of pages) {
      mkdirSync(dirname(page), { recursive: true });
      writeFileSync(page, html);
    }
    const script = resolve("scripts/updateBridgeMetaTags.ts");
    execFileSync(process.execPath, [require.resolve("ts-node/dist/bin.js"), "--transpile-only", script], { cwd });
    for (const page of pages) assert.equal(readFileSync(page, "utf8"), expected);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});
