# Reliability and Testing Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Make the Garmin simulator server trustworthy on macOS and Windows, then add tools for testing watch faces and apps.

**Architecture:** Native code (Swift, PowerShell) stays thin: it lists menus, dialogs and controls, and performs one action. All decisions (menu matching, label-to-field matching, read-back, parsing) live in shared TypeScript, so both platforms behave the same and most logic is testable without a simulator. Tools are registered through one wrapper that applies the action queue and the session lock.

**Tech Stack:** TypeScript 5.9, Node 20.9+, `@modelcontextprotocol/sdk`, zod 4, sharp 0.35, Swift, Windows PowerShell 5.1, `node:test`.

**Spec:** `docs/superpowers/specs/2026-12-22-reliability-and-testing-tools-design.md` (bug numbers below refer to its table)

## Global Constraints

- All 25 existing tool names keep working. Existing parameters keep their names and meaning.
- Every native command exists on both platforms with the same JSON shape.
- No tool reports success without checking the result where the simulator lets us read it.
- `hold_ms`, `duration_ms`: 1 to 10,000. `wait_ms`: 0 to 30,000. `timeout_ms`: up to 120,000.
- Never copy Garmin device files into the repo; test devices are synthetic.
- Tests never send mouse or keyboard input on a developer's machine. Only `npm run test:live` does, and it says so first.
- New suites use `node:test`, one file per subject, in `test/*.test.ts`.
- Commits end with `Co-Authored-By: Claude Opus 5.6 <noreply@anthropic.com>`.
- Windows results come from CI. Do not describe Windows behaviour as verified against the real simulator.

## Review Focus

1. The native helper dies or hangs mid-call: the call fails with a clear message and the next one works (Task 6).
2. The session holding the simulator was killed: the next session takes over at once (Task 8).
3. A watch face that never stops moving: waiting ends at the cap and says it did not settle (Task 9).
4. A watch without always-on mode: `check_always_on` answers `supported: false`, not an error or a pass (Task 12).
5. One watch in a multi-device run fails to build: the others still run and the failure is listed (Task 15).

## File Structure

| File | Responsibility |
|---|---|
| `src/simulator/child-process.ts` | Start SDK tools, end whole process trees |
| `src/simulator/log-buffer.ts` | Line decoding, log entries, filtering |
| `src/simulator/native-helper.ts` | Long-lived native helper, timeouts, restart |
| `src/simulator/menu.ts` | List, match, press and verify menu items |
| `src/simulator/dialogs.ts` | List dialogs, match labels to fields, fill, close |
| `src/simulator/session-lock.ts`, `action-queue.ts` | One session, one action at a time |
| `src/simulator/settle.ts` | Wait for the screen to settle or change |
| `src/simulator/settings.ts` | Named settings mapped to menus and dialogs |
| `src/tools/define.ts` | Register a tool with queue, lock and annotations |
| `src/tools/{settings,watchface,wait,compare,scenario,multi-device}.ts` | New tool handlers |
| `test/support/sdk-root.ts` | Synthetic Connect IQ folder for tests |
| `test/live-simulator.ts` | Opt-in checks against the real simulator |
| `.github/workflows/ci.yml` | macOS and Windows test runs |

---

## Part 1: Reliability

### Task 1: Tests that run anywhere, on both platforms

**Files:** Create `test/support/sdk-root.ts`, `.github/workflows/ci.yml`. Modify `test/run-unit-tests.mjs`, `test/metadata.test.ts`, `test/tools.test.ts`.

**Interfaces:** Produces `createSdkRoot(options?: { sdkVersions?: string[] }): Promise<{ root: string; cleanup(): Promise<void> }>`. It writes devices `testround` (454x454 round touch, AMOLED, display at 134,221, bezel 713x921, keys enter/up/menu(hold, same place as up)/down/esc, name "Test Round®") and `testsquare` (240x240 rectangle, no touch, name "Test Square"), and stub `monkeyc`/`monkeydo` that print `ARGS <args>`.

- [ ] **Step 1:** Point `tools.test.ts` at `createSdkRoot()` through `GARMIN_CONNECTIQ_ROOT`, replacing `fenix847mm`/`venu3` with the synthetic devices and keeping every existing assertion. In `metadata.test.ts`, run the parser tests on synthetic devices; keep the real-device tests, printing `SKIP real devices: no SDK installed` when `locateGarminSdk()` throws.
- [ ] **Step 2:** Run `GARMIN_CONNECTIQ_ROOT=$(mktemp -d) npm test`. Expected: FAIL in `metadata` and `tools` until the fixture is wired in, then 7 suites pass.
- [ ] **Step 3:** Make the runner discover `test/*.test.ts` (excluding `e2e-*`), run up to 4 at once with output grouped per suite, and run `windows-native` alone afterwards because it needs window focus. Keep the `GARMIN_MCP_TEST_REPORT` JSON shape.
- [ ] **Step 4:** Add CI for `push` and `pull_request` on `macos-latest` and `windows-latest`, Node 22: `npm ci`, `npm run build`, `npm run typecheck:test`, `npm test`.
- [ ] **Step 5:** Run `npm test && npm run typecheck:test`. Expected: all pass. Commit `test: run every suite without an installed SDK, on macOS and Windows`.

### Task 2: Dependencies, licence, version, and starting from the npm link (bug 10)

**Files:** Modify `package.json`, `package-lock.json`, `src/index.ts`, `README.md`. Create `src/version.ts`, `test/startup.test.ts`.

**Interfaces:** Produces `VERSION: string`, read from `package.json`.

- [ ] **Step 1: Failing test** `starts when run through a symlink`: link a temp path to `dist/index.js`, connect an MCP `Client` over stdio with it, assert `listTools()` returns at least 25 tools and `client.getServerVersion()?.version` equals the `package.json` version. On Windows use a copied `.mjs` that imports the file URL, since links need privileges.
- [ ] **Step 2:** `npm run build && npx tsx test/startup.test.ts`. Expected: FAIL (connection closed).
- [ ] **Step 3:** Replace `isMainModule` with a comparison of `fs.realpathSync(process.argv[1])` and `fileURLToPath(import.meta.url)`; for the Windows wrapper case, export `main` and call it from the wrapper.
- [ ] **Step 4:** Upgrade to zod 4, sharp 0.35.6 and the current MCP SDK 1.x; run `npm audit fix`. Set version `0.2.0`, `"license": "Apache-2.0"`, `"engines": {"node": ">=20.9.0"}`, `"files": ["dist","bin","src/native","README.md","LICENSE"]`. README licence becomes Apache-2.0.
- [ ] **Step 5:** Run `npm run build && npm test && npm audit --audit-level=high`. Expected: all pass, exit 0. Commit `fix: start from the npm link; update vulnerable dependencies`.

### Task 3: End whole process trees (bugs 1, 16)

**Files:** Create `src/simulator/child-process.ts`, `test/child-process.test.ts`. Modify `src/simulator/process-manager.ts`, `src/index.ts`.

**Interfaces:** Produces `spawnSdkTool(tool: string, args: string[], options?: { cwd?: string }): ChildProcess` (moved; `detached: true` except on Windows) and `killTree(child: ChildProcess, graceMs?: number): Promise<void>` (default 1000; resolves once every member is gone). `SimulatorProcessManager` gains `dispose(): void`, a synchronous kill of every tracked child for process exit.

- [ ] **Step 1: Failing tests**, using a fake launcher that starts a grandchild without `exec` and writes its pid to a file:

```ts
test("stopActiveApp ends the launcher's child", …)      // process.kill(pid, 0) throws afterwards
test("no log lines arrive after stop", …)               // buffer length unchanged 500 ms later
test("a timed-out unit test leaves nothing running", …)
test("runUnitTests stops the running app first", …)     // app grandchild gone before tests start
test("two parallel runAppInSimulator calls leave one launcher", …)
```

- [ ] **Step 2:** `npx tsx test/child-process.test.ts`. Expected: all five FAIL.
- [ ] **Step 3:** Implement. macOS: signal the process group (`process.kill(-pid, "SIGTERM")`, then `SIGKILL` after `graceMs`). Windows: `taskkill /PID <pid> /T /F`. Track test runs and builds as well as the app. `runAppInSimulator` waits for an earlier call to finish starting. `isAppRunning()` uses `exitCode`/`signalCode`, not `killed`.
- [ ] **Step 4:** Rerun plus `npx tsx test/unit-runner.test.ts` and `test/process-manager.test.ts`. Expected: PASS. Commit `fix: stop the whole launcher process tree`.

### Task 4: Whole, separate, filterable logs (bug 11)

**Files:** Create `src/simulator/log-buffer.ts`, `test/log-buffer.test.ts`. Modify `process-manager.ts`, `src/tools/visual.ts`, `src/index.ts`.

**Interfaces:**

```ts
interface LogEntry { id: number; time: string; source: string; text: string }
interface LogQuery { after?: number; contains?: string; source?: string; lines?: number }
class LineDecoder { push(chunk: Buffer): string[]; flush(): string[] }        // one per stream
class LogBuffer { constructor(capacity: number); add(source: string, text: string): void;
  read(q?: LogQuery): { entries: LogEntry[]; cursor: number; lost: boolean }; clear(): void; get cursor(): number }
```

`processManager.appLogs` holds 10,000 entries, `processManager.buildLogs` 2,000. `appendLog`, `getLogs` and `clearLogs` stay and act on `appLogs`. `processManager.crash?: string` holds the first `Encountered an app crash` or `Unhandled Exception` line since the last run.

- [ ] **Step 1: Failing tests:** `Temp 21°C ok\n` split inside the two bytes of `°` gives exactly one entry with that text; 5,000 build lines leave an earlier app line readable; `read({ after })` returns only newer entries; `contains` ignores case; `lost` is true once entries after `after` were dropped; a crash line printed 100 ms after launch sets `crash`.
- [ ] **Step 2:** Run `npx tsx test/log-buffer.test.ts`. Expected: FAIL. Implement with `StringDecoder`.
- [ ] **Step 3:** `get_app_logs` gains `after`, `contains`, `source` and `log: "app" | "build"` (default `app`); its text output keeps its format and ends with `Cursor: <n>`. `simulator_status` gains `app: { running, prgPath?, deviceId?, crash? }`.
- [ ] **Step 4:** `npm test`. Expected: PASS. Commit `fix: keep log lines whole and build output separate`.

### Task 5: Right watch, right place, right paths (bugs 2, 3, 12, 14, 15)

**Files:** Modify `src/tools/shared.ts`, `navigation.ts`, `lifecycle.ts`, `testing.ts`, `src/config/sdk-locator.ts`, `process-manager.ts`. Create `src/tools/define.ts`, `test/targeting.test.ts`.

**Interfaces:** Produces `setActiveDeviceId(id: string): void` (replaces `setManualActiveDeviceId`; also called by `run_app` and `run_unit_tests`), `toWatchPoint(profile: DeviceProfile, x: number, y: number, normalized?: boolean): Point`, and `deviceFromWindowTitle(title: string | undefined, devicesDir?: string): string | undefined`.

- [ ] **Step 1: Failing tests:**

```ts
// after set_active_device("testround"), running a prg on "testsquare" makes testsquare active
assert.throws(() => toWatchPoint(round, 5000, 10), /outside the 454x454 display/);
assert.throws(() => toWatchPoint(round, 0.5, 0.5), /normalized: true/);
assert.throws(() => toWatchPoint(round, 1.5, 0.5, true), /between 0 and 1/);
assert.deepEqual(toWatchPoint(round, 1, 1, true), { x: 453, y: 453 });
assert.equal(deviceFromWindowTitle("CIQ Simulator - Test Round® (6.0.3)"), "testround");
assert.equal(deviceFromWindowTitle("CIQ Simulator - Unknown (1.0)"), undefined);
// SDK folders 9.2.0 and 9.10.0: 9.10.0 is chosen
// build_app with jungle_file "test.jungle": monkeyc receives -f <project_dir>/test.jungle
// snapshot with no storage folder: fails twice with the same "no app storage yet" message, leaves no folder
```

- [ ] **Step 2:** Run it. Expected: FAIL. Implement; `developer_key_path` and `output_prg_path` resolve against `project_dir` too. Add `GARMIN_DEVELOPER_KEY` after the project folder in the key search.
- [ ] **Step 3:** Create `src/tools/define.ts` with the limits from Global Constraints as shared zod schemas (`holdMs`, `waitMs`, `timeoutMs`), and use them in every tool.
- [ ] **Step 4:** `npm test`. Expected: PASS. Commit `fix: target the watch on screen and reject points outside it`.

### Task 6: One long-lived native helper, with safe input (bugs 4, 13, 17)

**Files:** Create `src/simulator/native-helper.ts`, `test/native-helper.test.ts`. Modify `src/native/macos-bridge.swift`, `src/native/windows-bridge.ps1`, `src/simulator/bridge.ts`, `src/types.ts`, `src/tools/shared.ts`, `test/windows-native.test.ts`, `test/fixtures/windows-simulator.cs`.

**Interfaces:**

```ts
class NativeHelper { constructor(start: () => ChildProcess); call(args: string[], timeoutMs?: number): Promise<any>; dispose(): void }
runBridgeCommand(args: string[], timeoutMs?: number): Promise<any>   // unchanged for callers; default 15_000
```

Protocol for the new `serve` mode, both platforms: one request and one response per line, each the base64 of UTF-8 JSON. Request `{ id, args, simulatorPath? }`, response `{ id, result }`. End of input ends the helper. One-shot use keeps working for debugging and the native tests. `window-info` gains `title`.

- [ ] **Step 1: Failing tests** with a fake Node helper: replies are matched by id; "Forerunner®" survives the round trip; a helper that exits mid-call rejects with `/helper stopped/` and the next call succeeds in a new process; a silent helper rejects with `/timed out/` and is replaced; `dispose()` ends the process.
- [ ] **Step 2:** Run it. Expected: FAIL. Implement `NativeHelper`; add hold and drag durations to the timeout.
- [ ] **Step 3: Swift.** `serve` reads stdin on a background thread and handles each command on the main queue while the main run loop runs; without the run loop, `NSWorkspace` and `isTerminated` never refresh. `terminate` waits up to 8 s for `kill(pid, 0)` to fail.
- [ ] **Step 4: Swift input guard.** `click` and `drag` use `AXUIElementCopyElementAtPosition` and continue only if that element belongs to the simulator; `key` continues only if the simulator is the frontmost app. Poll up to 1 s after activation. Otherwise return `ok: false` with `The simulator is covered by <app>; no input was sent.`
- [ ] **Step 5: PowerShell.** Add the same `serve` loop so types compile once, set `[Console]::OutputEncoding` to UTF-8 without BOM for one-shot use, return `title`, and wait up to 8 s in `terminate`.
- [ ] **Step 6: Windows native tests:** window title "Fixture Forerunner®" is returned intact in one-shot and serve modes; 10 `window-info` calls through one helper reuse one process.
- [ ] **Step 7:** Use `deviceFromWindowTitle` in screenshot and input tools: the watch on screen wins, and the result says so when it differs from the requested device.
- [ ] **Step 8:** `npm run build && npm test`. Expected: PASS. Commit `perf: keep one native helper running; guard input on macOS`.

### Task 7: Menus and dialogs that tell the truth (bugs 7, 8, 9, 18)

**Files:** Create `src/simulator/menu.ts`, `src/simulator/dialogs.ts`, `test/menu.test.ts`, `test/dialogs.test.ts`. Modify both native bridges, `src/tools/environment.ts`, `lifecycle.ts`, `testing.ts`, Windows fixture and test.

**Interfaces:**

```ts
interface MenuItem { path: string[]; enabled: boolean; checked: boolean; hasSubmenu: boolean }
interface UiNode { path: number[]; AXRole?: string; AXSubrole?: string; AXTitle?: string; AXValue?: string | number;
  AXEnabled?: boolean; AXFrame?: Rect; children?: UiNode[] }
interface SimulatorDialog { title: string; text: string[]; node: UiNode }
listMenu(): Promise<MenuItem[]>
resolveMenuItem(items: MenuItem[], path: string[]): MenuItem            // throws with candidates
pressMenu(path: string[], expect?: { checked: boolean }): Promise<{ item: MenuItem; verified: boolean; dialogs: SimulatorDialog[] }>
listDialogs(): Promise<SimulatorDialog[]>
closeDialog(dialog: SimulatorDialog): Promise<void>
```

New native commands: `menu-list` (File, Settings, Simulation, Data Fields and adb Connection only), `dialogs` (every simulator window except the main one, with its tree), and `ui-action <path> close`. `menu` now takes exact titles. `ui-tree` adds `AXFrame`, `AXSubrole` and, on Windows, `AXValue`.

- [ ] **Step 1: Failing tests** for `resolveMenuItem`, with the real menu order as data:

```ts
resolve(["Settings","Connection Type","BLE","Connected"])      // "Connected", not "Not Connected"
resolve(["Settings","Connection Type","WiFi","Connected"])     // unique partial "WiFi (Bulk Download/Media Sync)"
resolve(["settings","units display","metric"])                 // case-insensitive
assert.throws(() => resolve(["Settings","Set"]), /matches several.*Set User Profile/s);
assert.throws(() => resolve(["Apple","Restart…"]), /not found/);
assert.throws(() => resolve(["Simulation","Complications"]), /disabled/);   // enabled: false
```

- [ ] **Step 2:** Run it. Expected: FAIL. Implement. `pressMenu` re-reads the item when it is checkable or `expect` is given, and presses again up to 3 times, 400 ms apart. If a dialog that was already open blocks the change, throw with its text.
- [ ] **Step 3:** Native commands in Swift (`AXMenuItemMarkChar`, `AXEnabled`) and PowerShell (`GetMenuState`: checked is `0x8`, disabled is `0x3`; send `WM_INITMENUPOPUP` first so states are current).
- [ ] **Step 4:** `inspect_ui` leaves out the Apple, application, Services, Window and Help menus but keeps index numbering; `act_on_ui` refuses paths inside them with `That menu belongs to macOS, not the simulator.`
- [ ] **Step 5:** `trigger_menu_action` and `set_glance_mode` use `pressMenu`; results list open dialogs. `stop_app` ends the launcher, then presses `File > Kill App` when enabled, and returns `{ stopped, launcherStopped, appClosed }`.
- [ ] **Step 6: Windows fixture** gains a `menus` mode (checked and disabled items, `Connected` after `Not Connected`) and a `warning` mode (modal dialog with text). Tests: `menu-list` flags are right; pressing an item checks it; `dialogs` returns the warning text; `close` closes it.
- [ ] **Step 7:** `npm run build && npm test`. Expected: PASS. Commit `fix: match menus exactly, read results back, report dialogs`.

### Task 8: One action at a time, one session at a time (bugs 5, 6)

**Files:** Create `src/simulator/action-queue.ts`, `src/simulator/session-lock.ts`, `test/session.test.ts`. Modify `src/tools/define.ts`, `src/index.ts`, `lifecycle.ts`.

**Interfaces:**

```ts
class ActionQueue { run<T>(work: () => Promise<T>): Promise<T> }
interface LockInfo { pid: number; project: string; since: string; lastUsed: string }
class SessionLock { constructor(o?: { file?: string; idleMs?: number; now?: () => number });
  acquire(takeOver?: boolean): { ok: true } | { ok: false; holder: LockInfo }; release(): void; holder(): LockInfo | undefined }
type ToolMode = "read" | "simulator" | "interrupt";
type ToolResult = { content: McpToolContent[]; structuredContent?: Record<string, unknown>; isError?: boolean };
defineTool(server, { name, description, schema, mode, annotations? }, handler): void    // uses registerTool
```

Lock file: `<os.tmpdir()>/garmin-simulator-mcp.lock`. Idle limit 300,000 ms (`GARMIN_SIMULATOR_LOCK_IDLE_MS`). `simulator` tools take the lock and the queue; `interrupt` (`stop_app`, `terminate_simulator`) takes only the lock; `read` takes neither: status, devices, build, screenshot, logs, `inspect_ui`, OCR, snapshot, `wait_for`, `compare_screenshot`. Tools that open a simulator window to read it (`get_simulator_settings`, `get_memory_usage`, `check_always_on`) are `simulator` tools.

- [ ] **Step 1: Failing tests:** three queued jobs never overlap and one failure does not stop the next; a second live process is refused and gets the holder's pid and project; a dead holder is replaced at once; an idle holder is replaced after 300,000 ms; `takeOver` always wins; `release()` leaves another session's lock alone; `stop_app` completes while `run_unit_tests` is waiting on a fake runner.
- [ ] **Step 2:** Run it. Expected: FAIL. Implement; create the file with flag `wx`, replace by rename, then re-read to confirm ownership. Release on exit and on `terminate_simulator`.
- [ ] **Step 3:** Move all registrations to `defineTool`. `launch_simulator` gains `take_over?: boolean`. `simulator_status` gains `session: { heldBy?: LockInfo, mine: boolean }`. Refusal text: `The simulator is in use by another session (pid N, <project>), last active <time>. Wait, or call launch_simulator with take_over: true.` Add server `instructions` covering the usual order of calls.
- [ ] **Step 4:** `npm run build && npm test`. Expected: PASS. Commit `feat: let one session drive the simulator at a time`.

---

## Part 2: Speed

### Task 9: Settle, crop once, answer briefly

**Files:** Create `src/simulator/settle.ts`, `test/settle.test.ts`. Modify `image-processor.ts`, `shared.ts`, `navigation.ts`, `environment.ts`, `lifecycle.ts`, `test/bridge.test.ts`.

**Interfaces:** Produces `waitForSettledScreen(capture: () => Promise<Buffer>, o?: { minMs?: number; maxMs?: number; quietMs?: number }): Promise<{ settled: boolean; waitedMs: number; frame: Buffer }>` (defaults 120, 900, 150; frames are raw pixels of the display crop) and `actThenCapture(args: { wait_ms?: number; capture_after?: boolean; device_id?: string }, act: () => Promise<string>): Promise<ToolResult>`, which replaces the repeated capture blocks in the navigation and menu tools.

`ToolResult` comes from Task 8.

- [ ] **Step 1: Failing tests:** two equal frames settle before `maxMs`; frames that always differ end at `maxMs` with `settled: false`; explicit `wait_ms` skips settling; the `screen` view equals the old pipeline's pixels within 2 per channel on a synthetic 2x window at offset (0, 28); `handleListDevices({})` for 176 generated devices is at most 16,000 characters and still has `deviceId` and `displayName`.
- [ ] **Step 2:** Run it. Expected: FAIL. Implement. `list_devices` returns compact JSON with `screen: "454x454 round touch"`; `details: true` or 5 or fewer matches adds buttons. `run_app` returns when the screen settles after launch instead of always waiting 2,500 ms.
- [ ] **Step 3:** `npm test`. Expected: PASS. Commit `perf: wait for the screen, not the clock`.

---

## Part 3: Testing tools

### Task 10: Fill any simulator dialog; fire background events

**Files:** Modify `dialogs.ts`, both bridges, `src/index.ts`, Windows fixture and test. Create `src/tools/settings.ts`; extend `test/dialogs.test.ts`.

**Interfaces:**

```ts
type FieldValue = string | number | boolean;
type ControlKind = "text" | "checkbox" | "choice" | "date" | "list" | "button" | "label" | "other";
controlKind(node: UiNode): ControlKind                      // maps macOS and Windows roles
findControls(window: UiNode, label: string): UiNode[]
readDialogFields(window: UiNode): Record<string, FieldValue>
editDialog(menuPath: string[], fields: Record<string, FieldValue>, button?: string): Promise<{ before: Record<string, FieldValue>; after: Record<string, FieldValue> }>
```

New native actions: `ui-action <path> choose <title>` (pop-up and combo boxes) and `set-date <ISO 8601>`. Windows sets date pickers with `DTM_SETSYSTEMTIME` (`0x1002`) through memory allocated in the simulator process.

`findControls`: ignore a trailing colon and case in labels. Use controls whose vertical centre is within one label height of the label's centre and to its right, up to the next label on that row; if there are none, use the first row of controls below the label. A date value fills every date control found.

- [ ] **Step 1: Failing tests** with trees recorded from the live dialogs: "Battery Percentage" finds the 50.0 field and not "Days Remaining"; "Observation Location Position" finds two fields; "Set Simulation Date and Time" (label above) finds both date controls; "Target" finds the pop-up below it; an unknown label throws and lists the labels available; the same assertions pass on a Windows-shaped tree.
- [ ] **Step 2:** Run it. Expected: FAIL. Implement. `editDialog` reads every value back before pressing `button` (default OK, else Apply), closes the dialog on any failure, and throws if it stays open.
- [ ] **Step 3:** Register `edit_simulator_dialog { menu_path, fields, button? }` and `trigger_background_event { event, app? }`, where `event` is one of the dialog's Event Type choices, checked against the dialog itself.
- [ ] **Step 4: Windows fixture** `dialog` mode: labels with a number box, check box, combo box and date picker. Test that each value set is read back and OK closes the dialog.
- [ ] **Step 5:** `npm run build && npm test`. Expected: PASS. Commit `feat: fill simulator dialogs by label`.

### Task 11: Named settings

**Files:** Create `src/simulator/settings.ts`, `test/settings.test.ts`. Modify `src/tools/settings.ts`, `src/index.ts`.

**Interfaces:** Produces `readSettings(): Promise<Partial<SimulatorSettings>>` and `writeSettings(changes: Partial<SimulatorSettings>): Promise<{ before, after }>`, driven by one table:

| Key | Values | Where |
|---|---|---|
| `units` | metric, statute | Settings > Units Display |
| `clock` | 12h, 24h | Settings > Time Display > 12 Hour, 24 Hour |
| `language` | three-letter code, e.g. `eng` | Settings > Language, item ending `(eng)` |
| `phone_connection` | not_initialized, not_connected, connected | Settings > Connection Type > BLE |
| `display_mode` | high_power, always_on, off | Settings > Display Mode |
| `glance_mode` | boolean | Settings > Glance Launch Mode |
| `sleep_mode`, `do_not_disturb`, `touch` | boolean | Settings > Sleep Mode, Do Not Disturb, Toggle Touch Screen |
| `battery_percent` (0 to 100), `battery_days_remaining`, `battery_charging` | number, number, boolean | Settings > Set Battery Status |
| `notification_count` | 0 to 99 | Settings > Set Phone Notifications |

- [ ] **Step 1: Failing tests** with a fake menu and dialog layer: every key round-trips; a boolean already at its target is not pressed; a value that does not stick after 3 tries throws naming the key; a disabled item reports `not available on this watch`; battery changes open the dialog once.
- [ ] **Step 2:** Run it. Expected: FAIL. Implement and register `get_simulator_settings` and `set_simulator_settings { changes }` with a strict schema.
- [ ] **Step 3:** `npm test`. Expected: PASS. Commit `feat: read and set simulator settings`.

### Task 12: Always-on and memory checks

**Files:** Create `src/tools/watchface.ts`, `test/watchface.test.ts`. Modify `src/index.ts`.

**Interfaces:** Produces `parseHeatMap(text: string[]): { powerMode?: string; screenProtection?: boolean; burnIn?: boolean; luminancePercent?: number }`, `parseLuminanceLimit(text: string[]): number | undefined`, `parseMemory(text: string[]): { currentKb, limitKb, peakKb, objects, objectLimit, peakObjects }`.

- [ ] **Step 1: Failing tests** using the recorded text:

```ts
parseHeatMap(["Power Mode: OFF\nScreen Protection: ON\nBurn-in State: YES\nLuminance Usage: 18.17%\n"])
  // { powerMode: "OFF", screenProtection: true, burnIn: true, luminancePercent: 18.17 }
parseLuminanceLimit(["Warning!\nScreen update will be shutoff due to display luminance exceeding 10% of maximum display luminance in low power mode. …"]) // 10
parseMemory(["Memory Usage: 12.1/123.8kB","Peak Memory: 13.6kB","Object Usage: 31/65535","Peak Objects: 46"])
  // { currentKb: 12.1, limitKb: 123.8, peakKb: 13.6, objects: 31, objectLimit: 65535, peakObjects: 46 }
// no Always-On item, or disabled: { supported: false }
// a failure half-way still restores the previous display mode
// heat map text missing: passed is undefined with a reason, never true
```

- [ ] **Step 2:** Run it. Expected: FAIL. Implement `check_always_on { observe_ms? = 3000 }`: remember the display mode, switch to always-on, capture, watch for a warning, read `File > View Screen Heat Map`, dismiss the warning, close the window, restore and verify the mode. Return `{ supported, passed, burnIn, luminancePercent, limitPercent, warning, restored }` plus the screenshot; `passed` is `burnIn === false` and no warning. Register `get_memory_usage` using `File > View Memory`.
- [ ] **Step 3:** `npm test`. Expected: PASS. Commit `feat: check always-on burn-in and memory use`.

### Task 13: Waiting and comparing

**Files:** Create `src/tools/wait.ts`, `src/tools/compare.ts`, `test/compare.test.ts`, `test/wait.test.ts`. Modify `src/index.ts`.

**Interfaces:** Produces `compareImages(a: Buffer, b: Buffer, o?: { round?: boolean; ignore?: Rect[]; channelThreshold?: number }): Promise<{ diffPercent: number; diffPng: Buffer }>` (threshold 16; `round` ignores pixels outside the inscribed circle; percent is of compared pixels).

- [ ] **Step 1: Failing tests:** identical images give 0; a 10x10 change in 100x100 gives 1; the same change inside an ignored region gives 0; a corner change with `round` gives 0; different sizes throw with both sizes; a log line arriving after 200 ms is found; an old line before `after` is not; a timeout returns `matched: false` and `isError`.
- [ ] **Step 2:** Run them. Expected: FAIL. Implement and register:
  - `wait_for { for: "log" | "screen_change" | "screen_stable", text?, after?, timeout_ms? = 10000 }`
  - `compare_screenshot { baseline_path, max_diff_percent? = 0.5, ignore_regions?, update_baseline? = false, device_id? }`. A missing baseline is an error unless `update_baseline`. The diff is saved beside the baseline as `<name>.diff.png`.
- [ ] **Step 3:** `npm test`. Expected: PASS. Commit `feat: wait for logs or screen; compare screenshots`.

### Task 14: Build errors and test scenarios

**Files:** Create `src/tools/scenario.ts`, `test/scenario.test.ts`, `test/build-diagnostics.test.ts`. Modify `process-manager.ts`, `lifecycle.ts`, `src/index.ts`.

**Interfaces:** Produces `parseDiagnostics(output: string): Array<{ severity: "error" | "warning"; device?: string; file?: string; line?: number; column?: number; message: string }>` and `runScenario(input: Scenario, ctx: { directory: string; logs: LogBuffer; execute(action: string, args: object): Promise<ToolResult> }): Promise<ScenarioReport>`. `Scenario` and `ScenarioStep` are inferred from the tool's zod schema; `ScenarioReport` is `{ name, passed, failedStep?, durationMs, steps: Array<{ index, action, passed, durationMs, screenshot?, error? }>, reportPath }`.

- [ ] **Step 1: Failing tests** for diagnostics: `ERROR: fr970: /p/App.mc:12,4: Undefined symbol 'x'` and the same with `C:\p\App.mc` give file, line 12, column 4; `WARNING: fr970: The launcher icon (16x16) isn't compatible…` has a device and no file; `ERROR: Target device id 'fr970' is not enabled…` has neither.
- [ ] **Step 2: Failing tests** for scenarios with a fake `execute`: stops at the first failure and marks it; captures a failure screenshot; `assert_logs` sees only lines since the scenario began; lost log entries fail `assert_no_errors`; `assert_memory_below` compares `peakKb`; the deadline stops the run; `report.json` is written.
- [ ] **Step 3:** Run both. Expected: FAIL. Implement. Step actions: the input tools, `set_simulator_settings`, `edit_simulator_dialog`, `trigger_background_event`, `check_always_on`, `wait_for`, `compare_screenshot`, `get_screenshot`, `wait { ms }`, `assert_logs { contains }`, `assert_no_errors`, `assert_text { contains }` (OCR), `assert_memory_below { kb }`. Limits: 100 steps, `timeout_ms` default 60,000. Reports go to `GARMIN_ARTIFACT_DIR` or `<tmpdir>/garmin-simulator-mcp/scenarios/<time>-<id>/`. The scenario holds the queue once and calls handlers directly.
- [ ] **Step 4:** `build_app` gains `unit_test?: boolean` (adds `-t`) and returns `diagnostics`; raw output is included only when the build fails.
- [ ] **Step 5:** `npm test`. Expected: PASS. Commit `feat: structured build errors and test scenarios`.

### Task 15: Many watches at once

**Files:** Create `src/tools/multi-device.ts`, `test/multi-device.test.ts`. Modify `src/index.ts`.

**Interfaces:** Produces `testOnDevices(input: { project_dir: string; device_ids: string[]; steps?: ScenarioStep[]; jungle_file?: string }, deps): Promise<{ passed: boolean; results: DeviceResult[]; contactSheetPath: string }>` with `DeviceResult { deviceId; built; launched; passed; crash?; memory?; screenshotPath?; diagnostics?; error? }`.

- [ ] **Step 1: Failing tests** with fake build and run: of three devices with the second failing to build, the other two run and the second lists its diagnostics; a crash fails only that device; an unknown device id is rejected before any build; at most 2 builds run at once; the contact sheet has one labelled tile per device, including failed ones; the previously active device is active again at the end.
- [ ] **Step 2:** Run it. Expected: FAIL. Implement and register `test_on_devices` (1 to 20 devices). Each build goes to its own file in the artifact folder; runs are sequential.
- [ ] **Step 3:** `npm test`. Expected: PASS. Commit `feat: test a project across several watches`.

### Task 16: Prove it on the real simulator, and document it

**Files:** Create `test/live-simulator.ts`, `test/fixtures/watchface/` (our own small watch face: shows battery %, prints `BATTERY <n>`, `SLEEP`, `WAKE`, supports always-on with a few pixels), `test/fixtures/watchface-bright/` (fills the screen in always-on). Modify `test/e2e-simulator.test.ts`, `package.json`, `README.md`, `TESTING.md`; delete the outdated tool count comment in `src/index.ts`.

- [ ] **Step 1:** `npm run test:live` prints that it will use the mouse and keyboard, refuses to start if another session holds the simulator, and generates a temporary developer key. It then checks with PASS, FAIL or SKIP per line: launch; run; battery 15 shows in logs and on screen; phone connection connected and not connected; always-on passes for the small face and fails for the bright one with a luminance figure; memory; a menu press blocked by a dialog is reported; tap outside the display refused; `stop_app` leaves no launcher and the app closes; terminate reports success. It restores the settings it changed and closes the simulator only if it opened it.
- [ ] **Step 2:** Run it on macOS. Expected: no FAIL lines. Fix what it finds, adding a regression test for each. If `File > Kill App` or a dialog behaves differently from this plan, update the spec's evidence section.
- [ ] **Step 3:** Update the expected tool list in the e2e test to all 35 names. README: tool tables, settings, session lock, new environment variables, and the Windows statement from the spec. TESTING.md: how to run live checks.
- [ ] **Step 4:** Run `npm run build && npm run typecheck:test && npm test && npm audit --audit-level=high && npm run test:e2e`. Expected: all pass. Check that both CI jobs are green. Commit `test: live simulator checks; docs for the new tools`.
