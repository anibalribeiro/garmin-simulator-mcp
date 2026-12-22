import assert from "node:assert/strict";
import { test } from "node:test";
import { buildReport } from "../src/tools/lifecycle.js";
import { parseDiagnostics } from "../src/simulator/diagnostics.js";

// Lines as monkeyc 9.2.0 prints them.
test("errors name the file, line and column on both platforms", () => {
  for (const file of ["/p/App.mc", "C:\\p\\App.mc", "/Users/some one/My App/source/App.mc"]) {
    assert.deepEqual(parseDiagnostics(`ERROR: fr970: ${file}:12,4: Undefined symbol ':x' detected.`),
      [{ severity: "error", device: "fr970", file, line: 12, column: 4, message: "Undefined symbol ':x' detected." }]);
  }
});

test("messages about a watch, a whole file or the build have only what they name", () => {
  assert.deepEqual(parseDiagnostics([
    "WARNING: /p/manifest.xml: No supported languages are defined. Language-specific resources will be ignored.",
    "WARNING: fr970: The launcher icon (16x16) isn't compatible with the specified launcher icon size of the device 'fr970' (65x65).",
    "ERROR: Target device id 'fr970' is not enabled in the application manifest file.",
    "ERROR: Unable to load private key: /p/key.der: bad format",
  ].join("\r\n")), [
    { severity: "warning", file: "/p/manifest.xml", message: "No supported languages are defined. Language-specific resources will be ignored." },
    { severity: "warning", device: "fr970", message: "The launcher icon (16x16) isn't compatible with the specified launcher icon size of the device 'fr970' (65x65)." },
    { severity: "error", message: "Target device id 'fr970' is not enabled in the application manifest file." },
    { severity: "error", message: "Unable to load private key: /p/key.der: bad format" },
  ]);
});

test("other output is left out, and a repeated message counts once", () => {
  assert.deepEqual(parseDiagnostics("BUILD SUCCESSFUL\nPicked up JAVA_TOOL_OPTIONS\n"), []);
  assert.equal(parseDiagnostics("ERROR: broken\nERROR: broken\n").length, 1);
});

test("raw compiler output is only returned when the build fails", () => {
  const result = { success: true, exitCode: 0, outputPrgPath: "/p/app.prg", stdout: "BUILD SUCCESSFUL\n", stderr: "WARNING: fr970: Icon\n" };
  assert.deepEqual(buildReport("fr970", result), {
    success: true, exitCode: 0, deviceId: "fr970", outputPrgPath: "/p/app.prg", diagnostics: [{ severity: "warning", device: "fr970", message: "Icon" }],
  });
  const failed = buildReport("fr970", { ...result, success: false, exitCode: 100, stdout: "", stderr: "ERROR: broken\nTrace" });
  assert.deepEqual([failed.diagnostics.length, failed.stderr], [1, "ERROR: broken\nTrace"]);
});
