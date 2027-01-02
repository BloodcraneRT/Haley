import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { makeApp, ScriptedLlm } from "./helpers.js";

it("keeps the dashboard from loading anything from other sites, on every page address", async () => {
  const webDist = mkdtempSync(join(tmpdir(), "haley-web-"));
  writeFileSync(join(webDist, "index.html"), "<p>Haley</p>");
  const { app } = await makeApp(new ScriptedLlm(), { webDist });
  try {
    for (const url of ["/", "/index.html", "/kb/drafts/1"]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.body).toContain("Haley");
      const csp = res.headers["content-security-policy"];
      for (const part of ["default-src 'self'", "img-src 'self' data: blob:", "frame-ancestors 'none'"]) expect(csp).toContain(part);
      expect(csp).not.toContain("unsafe");
    }
  } finally {
    await app.close();
    rmSync(webDist, { recursive: true });
  }
});
