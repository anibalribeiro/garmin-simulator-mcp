import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const repo = fileURLToPath(new URL("../", import.meta.url));

/** Needs `npm run build` first: it starts the compiled server the way a client does. */
test("starts when run through a symlink, as npm's bin link does", async () => {
  await fs.access(path.join(repo, "dist/index.js"));
  const folder = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-startup-"));
  // Windows only allows folder junctions without extra privileges.
  const windows = process.platform === "win32";
  const link = path.join(folder, "garmin-emulator-mcp");
  await fs.symlink(windows ? repo : path.join(repo, "dist/index.js"), link, windows ? "junction" : "file");
  const client = new Client({ name: "startup-test", version: "1.0.0" }, { capabilities: {} });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [windows ? path.join(link, "dist/index.js") : link], stderr: "inherit" }));
    assert.ok((await client.listTools()).tools.length >= 25);
    const manifest = JSON.parse(await fs.readFile(path.join(repo, "package.json"), "utf8"));
    assert.equal(client.getServerVersion()?.version, manifest.version);
  } finally {
    await client.close();
    await fs.rm(folder, { recursive: true, force: true });
  }
});
