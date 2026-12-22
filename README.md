# Garmin Connect IQ Simulator MCP Server

[![macOS](https://img.shields.io/badge/platform-macOS%2013%2B-blue.svg)](https://apple.com)
[![Windows](https://img.shields.io/badge/platform-Windows-blue.svg)](https://www.microsoft.com/windows)
[![Connect IQ](https://img.shields.io/badge/Connect%20IQ-SDK%209.x-blue.svg)](https://developer.garmin.com/connect-iq/)
[![Model Context Protocol](https://img.shields.io/badge/MCP-stdio-green.svg)](https://modelcontextprotocol.io)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.6-blue.svg)](https://www.typescriptlang.org)

A Model Context Protocol (MCP) server providing metadata-driven automation, input synthesis, and visual inspection for the Garmin Connect IQ Simulator on macOS and Windows.

Enables AI coding agents (OpenCode, Antigravity, Claude Code, Cursor) to build, run, test, tap, swipe, press hardware buttons, read logs, and visually inspect Garmin watchfaces, data fields, and device apps. It can also change simulator settings, check always-on displays and memory, compare screenshots, run test scenarios, and test one project across many watches.

UI automation depends on platform permissions, window focus, simulator state, and device metadata; it is not a guarantee of deterministic app behavior or background-task isolation.

## Platform Support

- **macOS:** supported, using a Swift native bridge, macOS Accessibility, and `screencapture` with `ConnectIQ.app`.
- **Windows:** supported, using PowerShell, Windows UI Automation, and `PrintWindow` with `simulator.exe`. See [Windows Requirements & Limitations](#windows-requirements--limitations), including how far Windows has been tested.

---

## Architecture

```mermaid
flowchart TB
    LLM["LLM Agent (OpenCode / Antigravity / Claude / Cursor)"]
    MCP["Garmin Emulator MCP Server (TypeScript / Node.js)"]

    subgraph Engines["Core MCP Subsystems"]
        Meta["Device Metadata Engine\n(Parses simulator.json, compiler.json, simulator.ini)"]
        SDK["SDK & Shell Runner\n(monkeyc, monkeydo, bin/shell TCP 1234)"]
        Bridge["Platform Native UI Bridge\nmacOS: Swift / Quartz / Accessibility\nWindows: PowerShell / Win32 / UI Automation"]
        Img["Image Pipeline (sharp)\n(DPI normalization, watch screen crop, SVG debug overlay)"]
    end

    subgraph GarminEnv["Garmin Connect IQ Environment (macOS / Windows)"]
        SimApp["Simulator process\nConnectIQ.app / simulator.exe"]
        SimFiles["Platform Connect IQ data directory\nDevices/*/simulator.json & Sdks/*"]
    end

    LLM <-->|"MCP Protocol (stdio)"| MCP
    MCP --> Meta
    MCP --> SDK
    MCP --> Bridge
    MCP --> Img

    Meta -->|"Reads button & screen coordinates"| SimFiles
    SDK -->|"TCP :1234 (launch, push .prg, logs)"| SimApp
    Bridge -->|"Platform input, window capture,\nmenus and native dialogs"| SimApp
    Bridge -->|"Raw Window PNG"| Img
    Img -->|"Cropped Watch Screen PNG (base64)"| MCP
```

---

## Available MCP Tools

The server exposes 35 tools over stdio. Optional parameters are marked with `?`.

### 1. Lifecycle & Device Management

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `simulator_status` | _none_ | Returns running state, window, permissions, TCP port 1234, the active device, the watch on screen, the running app and its first crash line, and which session holds the simulator. Screen Recording and Accessibility permissions are macOS-specific; Windows reports them as `true`. |
| `launch_simulator` | `wait_ms?: number`, `take_over?: boolean` | Launches the simulator from the active SDK and waits for TCP port 1234 (default 15000ms). `take_over` takes it from another session that is still active. |
| `list_devices` | `query?: string`, `touch_only?: boolean`, `details?: boolean` | Lists installed devices with resolution, shape and touch support. Buttons are listed for five devices or fewer, or with `details`. |
| `set_active_device` | `device_id: string` | Sets the active device ID (e.g. `fenix847mm`, `venu3`, `fr965`) for subsequent simulator commands, button presses, and screenshot cropping. |
| `build_app` | `project_dir: string`, `device_id?: string`, `jungle_file?: string`, `developer_key_path?: string`, `output_prg_path?: string`, `unit_test?: boolean`, `extra_args?: string[]` | Compiles a project with `monkeyc`. Returns errors and warnings as file, line, column and message. `unit_test` builds for `run_unit_tests`. |
| `run_app` | `prg_path: string`, `device_id?: string`, `wait_ms?: number`, `capture_after?: boolean` | Closes the running app, runs a `.prg` with `monkeydo`, waits until it shows (up to 10 seconds, or exactly `wait_ms`), and returns a screenshot. |
| `stop_app` | _none_ | Closes the app on the watch (`File > Kill App`) and ends its launcher. `appClosed` says whether the app is known to have closed. Also ends a running scenario, `test_on_devices` or button sequence after its current step. |
| `run_unit_tests` | `prg_path: string`, `device_id?: string`, `test_name?: string`, `timeout_ms?: number` | Runs a compiled test `.prg` using `monkeydo -t` and returns raw output, parsed summary, exit status, signal, and timeout state (default timeout 30000ms). |
| `terminate_simulator` | `force?: boolean` | Closes the simulator without deleting stored data. Reserve `force: true` for an unresponsive simulator. |
| `test_on_devices` | `project_dir: string`, `device_ids: string[]`, `steps?: Step[]`, `jungle_file?: string`, `developer_key_path?: string` | Builds a project for up to 20 watches, runs it on each, and reports builds, crashes, memory and a contact sheet of all screens. `steps` run on every watch, as in `run_test_scenario`. |

### 2. Navigation & User Input Synthesis

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `press_button` | `button: string`, `hold?: boolean`, `hold_ms?: number`, `device_id?: string`, `method?: "mouse" \| "key"`, `capture_after?: boolean`, `wait_ms?: number` | Presses a physical bezel button (`select`, `back`, `up`, `down`, `menu`). Supports short click or long-press hold, returning the updated watch screen. |
| `press_button_sequence` | `steps: Array<{ button, hold?, hold_ms?, wait_ms? }>`, `device_id?: string`, `capture_after?: boolean` | Executes a sequence of button presses in order with delays between steps, returning the final watch screen. |
| `send_key` | `key?: string`, `key_code?: number`, `hold_ms?: number`, `capture_after?: boolean`, `wait_ms?: number`, `device_id?: string` | Sends a named key (`enter`, `esc`, `up`, `down`, `menu`, `space`) or platform-specific virtual key code to the simulator. Numeric codes differ between macOS and Windows; prefer named keys for portability. |
| `tap_screen` | `x: number`, `y: number`, `normalized?: boolean`, `device_id?: string`, `capture_after?: boolean`, `wait_ms?: number` | Clicks the watch touchscreen at display coordinates $(X, Y)$ or normalized $(0.0..1.0)$, returning the updated screen. |
| `swipe_screen` | `direction: "up" \| "down" \| "left" \| "right"`, `device_id?: string`, `capture_after?: boolean`, `wait_ms?: number` | Synthesizes a touch drag adhering to device gesture thresholds (e.g. right swipe triggers `onBack`), returning the updated screen. |
| `hold_screen` | `x: number`, `y: number`, `duration_ms?: number`, `normalized?: boolean`, `device_id?: string`, `capture_after?: boolean`, `wait_ms?: number` | Long-presses at specific watch display coordinates (default 1000ms), returning the updated screen. |

### 3. Visual Inspection & Logs

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `get_screenshot` | `view?: "screen" \| "bezel" \| "annotated"`, `device_id?: string`, `save_path?: string` | Captures the simulator window. `"screen"` crops to watch display (1:1 pixel mapping); `"bezel"` captures the watch frame; `"annotated"` draws button hitboxes and a coordinate grid. |
| `get_app_logs` | `lines?: number`, `clear?: boolean`, `after?: number`, `contains?: string`, `source?: "stdout" \| "stderr" \| "system"`, `log?: "app" \| "build"` | Retrieves console output, `System.println()` logs, and crash stack traces from the running app, or compiler output with `log: "build"`. Pass the returned `Cursor` as `after` to read only new lines. |
| `recognize_image_text` | `image_path: string` | Reads text in a saved PNG using macOS Vision or Windows OCR. Confidence is macOS-only; Windows needs an OCR language pack. The first call on macOS can take half a minute. |
| `wait_for` | `for: "log" \| "screen_change" \| "screen_stable"`, `text?: string`, `after?: number`, `timeout_ms?: number`, `device_id?: string` | Waits for new log text, a screen change, or a screen that stays still for half a second (default timeout 10000ms). |
| `compare_screenshot` | `baseline_path: string`, `max_diff_percent?: number`, `ignore_regions?: Rect[]`, `update_baseline?: boolean`, `device_id?: string` | Compares the screen with a saved PNG and fails above `max_diff_percent` (default 0.5). The difference is saved as `<name>.diff.png`. |

### 4. Testing

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `get_simulator_settings` | _none_ | Reads the [settings](#simulator-settings) below, and lists those the watch lacks. |
| `set_simulator_settings` | `changes: object` | Changes settings and checks each one. Returns the values before and after. |
| `check_always_on` | `observe_ms?: number`, `device_id?: string` | Switches to always-on mode, reads the simulator's burn-in warning and heat map, takes a screenshot, and puts the display mode back. Answers `supported: false` on watches without that mode. Needs a running app. |
| `get_memory_usage` | _none_ | Current and peak memory, the limit, and object counts. |
| `run_test_scenario` | `name: string`, `steps: Step[]`, `timeout_ms?: number` | Runs [steps](#test-scenarios) until one fails. Saves a report, the app's log and pictures. |
| `edit_simulator_dialog` | `menu_path: string[]`, `fields: object`, `button?: string` | Fills any simulator dialog by its visible labels, such as weather, position, user profile or activity data, and reports what the simulator kept. Dates are in local time; a date without a time means midnight. |
| `trigger_background_event` | `event: string`, `app?: string` | Sends a background event, such as `Temporal Event` or `Sleep Event`. |

#### Simulator settings

| Setting | Values |
| :--- | :--- |
| `units` | `metric`, `statute` |
| `clock` | `12h`, `24h` |
| `language` | Three-letter code, e.g. `eng` |
| `phone_connection` | `not_initialized`, `not_connected`, `connected` |
| `display_mode` | `high_power`, `always_on`, `off` |
| `glance_mode`, `sleep_mode`, `do_not_disturb`, `touch` | `true`, `false` |
| `battery_percent`, `battery_charging` | 0 to 100; `true`, `false` |
| `battery_days_remaining` | A number. Simulator 9.2.0 ignores it, which is reported as an error |
| `notification_count` | 0 to 99. Simulator 9.2.0 allows at most 20 |

#### Test scenarios

A step is an object with an `action` and that action's arguments:

- **Tools:** `press_button`, `press_button_sequence`, `send_key`, `tap_screen`, `swipe_screen`, `hold_screen`, `trigger_menu_action`, `set_simulator_settings`, `edit_simulator_dialog`, `trigger_background_event`, `check_always_on`, `wait_for`, `compare_screenshot`, `get_screenshot`.
- **Checks:** `assert_logs { contains }`, `assert_no_errors {}`, `assert_text { contains }`, `assert_memory_below { kb }`.
- **Pause:** `wait { ms }`.

```json
{
  "name": "low battery",
  "steps": [
    { "action": "set_simulator_settings", "changes": { "battery_percent": 10 } },
    { "action": "wait_for", "for": "log", "text": "low battery" },
    { "action": "compare_screenshot", "baseline_path": "/path/to/baselines/low-battery.png" },
    { "action": "assert_no_errors" }
  ]
}
```

- A `wait_for` step also counts what the last action already caused, even with screenshots in between.
- A crash fails the scenario at the step where it shows, with or without `assert_no_errors`.

In `test_on_devices`, `{device}` in `baseline_path` and `save_path` becomes the device ID, so each watch has its own baseline, and relative paths start from `project_dir`. Everywhere else a relative picture path starts from the server's folder, so give an absolute one.

### 5. Environment & Menus

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `trigger_menu_action` | `menu_path: string[]`, `capture_after?: boolean`, `wait_ms?: number` | Presses a simulator menu item (e.g. `["Simulation", "Activity Data"]`), and reports its check mark and any open dialog. |
| `set_glance_mode` | `enabled?: boolean`, `capture_after?: boolean`, `wait_ms?: number` | Selects `Launch in Glance Mode` or `Launch in Normal Mode`. Omit `enabled` to toggle. |
| `inspect_ui` | `depth?: number` | Reads the simulator's native Accessibility/UI Automation hierarchy, including menus and dialogs (depth 1–14, default 7). Available elements differ by platform; the watch app's drawn UI is not exposed as native controls. |
| `act_on_ui` | `path: number[]`, `action: "set" \| "select" \| "focus" \| "AXPress" \| "AXConfirm" \| "AXIncrement" \| "AXDecrement" \| "close"`, `value?: string` | Acts on a freshly inspected native element. Paths are ephemeral: call `inspect_ui` before acting. |
| `close_storage_editor` | _none_ | Closes the persistent-storage editor and verifies its window is gone; safe when already closed. |

### 6. App File Snapshots

| Tool | Parameters | Description |
| :--- | :--- | :--- |
| `snapshot_app_files` | `directory: string`, `app_names: string[]` | Creates an app-scoped backup and checksum manifest in a new directory outside simulator storage. Use an idle/stopped session with no background writes; this tool does not stop the app. |
| `restore_app_files` | `directory: string`, `app_names: string[]`, `confirm_stopped: true` | Validates a matching snapshot, restores its files, and removes matching app files created since the snapshot. Requires a stopped session with no background writes. |

## Execution & Storage Safety

- **One session at a time:** the first session that drives the simulator holds it, and others are refused until it closes or has been idle for five minutes. Tools that only read always work. `launch_simulator` with `take_over: true` takes it over.
- **Stopping long work:** scenarios, `test_on_devices`, `wait_for` and button sequences end after their current step when `stop_app` or `terminate_simulator` is called, when another session takes over, or when the client cancels or times out. What was done until then is reported.
- **Input only reaches the watch:** taps, buttons and keys are refused while a simulator dialog would get them. Answer the dialog with `inspect_ui` and `act_on_ui`.
- **Device selection:** `set_active_device` sets the default device; it does not switch the running simulator. Input and screenshots always use the watch on screen, and say so when it is another one.
- **Startup evidence:** `startupConfirmed: true` means the app was seen on screen. `launched: true` alone means only that its launcher is still running without an error.
- **Stopping:** `appClosed: false` means the app may still be on the watch. Neither result proves that background writes have stopped. To shut down the simulator, use `terminate_simulator`, verify stopped status with `simulator_status`, and relaunch separately when needed.
- **Test results:** `run_unit_tests` requires a complete, consistent, nonempty passing results table, no fatal runner output, and no signal or timeout. The current runner accepts exit code 0 or the SDK 9.3.0 exit-code-1 quirk; the latter is reported with `exitCodeWarning`. Unrecognized or incomplete output is not a pass.
- **Snapshot scope:** provide 1–8 uppercase PRG basenames without extensions or path separators (for example, `["MYAPP"]`). Names may contain letters, digits, `_`, and `-`, up to 64 characters; simulator container names such as `DATA` and `SETTINGS` are rejected. Snapshots cover only matching files under `GARMIN/APPS`: `DATA/<APP>.{DAT,IDX,IMT}`, `SETTINGS/<APP>.SET`, `MEDIA/<APP>.PRG`, and `DATA/{MEDIA/OBJSTORE,OBJSTORE}/<APP>/`.
- **Restore is destructive within that scope:** it overwrites matching files and deletes matching files absent from the snapshot. Use the same app names and storage root as the snapshot, and confirm no foreground or background writes are active before passing `confirm_stopped: true`; the flag is caller confirmation, not an automatic idle check. Snapshots do not include `GARMIN/sys.nfm`, so file-level restore is not a complete simulator reset.
- **OCR is supporting evidence:** recognized text does not replace storage assertions or functional tests.

---

## Coordinate Calibration & Display Scaling

1. **Watch Screen Crop (`view: "screen"`)**:
   Garmin devices have exact display bounding boxes specified in `Devices/<device_id>/simulator.json` (e.g. `454x454` at offset `(134, 221)` for `fenix847mm`).
   On macOS Retina displays ($2\times$ pixel density), the server scales the crop window dynamically and normalizes the output image back to $1\times$ logical device pixels (`454x454`). This reduces image pixel count by 75% compared with the same region at $2\times$ while matching code drawing coordinates 1:1; model token usage varies.

2. **macOS Title & Status Bar Calibration**:
   The calibration assumes a `28px` title bar when the window has sufficient height. With valid bezel dimensions, the client canvas origin is computed as:

   ```text
   originX = max(0, round((windowWidth - bezelWidth) / 2))
   originY = 28 if windowHeight >= bezelHeight + 28
             otherwise max(0, windowHeight - bezelHeight)
   ```

   An explicit fallback offset overrides `originY`; without valid bezel dimensions, the helper returns that offset or `(0, 28)`. Input coordinates are rounded to logical screen pixels. Use `get_screenshot` with `view: "annotated"` to inspect alignment if the simulator layout or device profile differs.

3. **Windows DPI Calibration**:
   The Windows bridge reports the native client-area offset and monitor DPI scale. Input coordinates combine that offset with scaled device coordinates; screenshot processing uses the client-area offset and normalizes the bezel and watch display back to device pixels. It does not use the macOS `28px` title-bar assumption.

---

## Required macOS Permissions

The terminal or IDE hosting the MCP server requires two standard macOS permissions:

1. **Screen Recording**:
   - Required by `/usr/sbin/screencapture` to capture simulator window buffers.
   - Prompted automatically on first screenshot or grant via:
     `System Settings > Privacy & Security > Screen & System Audio Recording`
2. **Accessibility**:
   - Required by `CGEvent` to synthesize mouse clicks, drags, and keystrokes, and by `AXUIElement` to trigger menu items.
   - Grant via:
     `System Settings > Privacy & Security > Accessibility`

Run `simulator_status` at any time to verify permission status.

## Windows Requirements & Limitations

- Windows PowerShell 5.1 and an interactive desktop session are required. Keep the simulator's main window visible; `PrintWindow` capture may not render correctly when minimized.
- Before input, the bridge waits for foreground activation and verifies the simulator still owns focus. If Windows refuses activation or another window takes focus before input begins, the command fails without sending input. Bring the simulator's main window to the foreground and retry.
- Windows UI Automation exposes different elements from macOS Accessibility. Inspect native controls afresh with `inspect_ui` instead of reusing paths from another platform or session.
- Numeric `key_code` values are Windows virtual key codes, not macOS key codes.
- OCR requires an installed OCR language pack and returns no confidence scores.
- **How far Windows is tested:** automated tests run on Windows against a stand-in window with real Windows menus, dialogs and controls. The menu, dialog, settings and testing tools have not been run against the real Garmin simulator on Windows. `npm run test:live` checks that on your machine.

---

## Installation & Setup

### 1. Prerequisites

- Node.js 20.9 or later and Java for the Garmin compiler. Prefer a currently supported Node.js LTS release.
- **macOS:** macOS 13 or later, Xcode Command Line Tools (`swiftc`), and the Screen Recording and Accessibility permissions described above.
- **Windows:** Windows PowerShell 5.1 and an interactive desktop session, as described above. No Swift compiler is needed.
- [Garmin Connect IQ SDK Manager](https://developer.garmin.com/connect-iq/sdk/), an installed SDK, and downloaded profiles for the devices you want to use. The server expects `bin/ConnectIQ.app`, `monkeyc`, `monkeydo`, and `shell` on macOS, or `bin/simulator.exe`, `monkeyc.bat`, `monkeydo.bat`, and `shell.exe` on Windows.
- A developer signing key for `build_app`. Pass `developer_key_path`, or set `GARMIN_DEVELOPER_KEY`, or let the server search project key files, SDK Manager configuration, the Connect IQ root, and home-directory defaults such as `~/.garmin/developer_key.der`.

The Connect IQ root defaults to:

| Platform | Connect IQ root |
| :--- | :--- |
| macOS | `~/Library/Application Support/Garmin/ConnectIQ` |
| Windows | `%APPDATA%\Garmin\ConnectIQ` |

SDK discovery reads `current-sdk.cfg`, falling back to the newest version under `Sdks/`. Device profiles are read from `Devices/`.

For a nonstandard installation, set `GARMIN_CONNECTIQ_ROOT` in the MCP server process environment to the Connect IQ root containing `Devices/` and `current-sdk.cfg` or `Sdks/` (not directly to an SDK's `bin/` directory).

Optional environment variables:

| Variable | Meaning |
| :--- | :--- |
| `GARMIN_CONNECTIQ_ROOT` | The Connect IQ root, as above |
| `GARMIN_DEVELOPER_KEY` | The signing key for projects without one of their own |
| `GARMIN_ARTIFACT_DIR` | Where scenario and device reports go (default: a folder in the system's temporary directory) |
| `GARMIN_SIMULATOR_LOCK_IDLE_MS` | How long an idle session keeps the simulator (default: 300000) |

### 2. Build from Source

```bash
git clone https://github.com/keponer/garmin-simulator-mcp.git
cd garmin-simulator-mcp
npm install
npm run build
```

This compiles:
- `bin/macos-bridge` on macOS (native Swift CLI helper)
- `dist/index.js` (TypeScript MCP server)

On Windows, `npm run build` skips Swift compilation. Keep `src/native/windows-bridge.ps1` in the repository layout alongside `dist/`; the built server loads that script at runtime.

### 3. Verify Setup

After configuring your MCP client below, call `simulator_status` to check permissions, then `list_devices` to confirm the target profile is installed. Call `launch_simulator`, build with `build_app`, and run the returned `.prg` with `run_app`, using the same `device_id` throughout. Inspect the screenshot and `get_app_logs` rather than relying on launcher status alone.

## Development & Testing

Run the regression suites, which need neither the simulator nor Garmin's SDK:

```bash
npm test
```

They use synthetic devices and a simulated menu. On Windows, `npm test` also includes the `windows-native` suite.

Type-check the test suite separately:

```bash
npm run typecheck:test
```

Check the tools against the real simulator. This uses the mouse and keyboard for about a minute, on a watch of your choice:

```bash
npm run test:live -- fr970
```

Run live client verification only in an isolated simulator session; it can press a button on the active app:

```bash
npm run test:e2e
```

Live captures may be conditionally skipped when permissions are unavailable; a skip is not a successful capture. See [TESTING.md](TESTING.md) for testing details and limitations.

Use `npm run build:ts` after TypeScript-only changes or `npm run build` when the native helper also changes. Reconnect/restart the MCP server connection so clients load rebuilt server code.

---

## Client Configuration

Use the absolute path to your checkout's `dist/index.js`. On Windows, use a JSON path such as `C:/Code/garmin-simulator-mcp/dist/index.js` (or escape backslashes as `\\`). The server command remains `node` on both platforms.

### Claude Desktop (`claude_desktop_config.json`)

Add to `~/Library/Application Support/Claude/claude_desktop_config.json` on macOS or `%APPDATA%\Claude\claude_desktop_config.json` on Windows:

```json
{
  "mcpServers": {
    "garmin-emulator": {
      "command": "node",
      "args": [
        "/path/to/garmin-emulator-mcp/dist/index.js"
      ]
    }
  }
}
```

### Cursor (`.cursor/mcp.json`)

Add to `.cursor/mcp.json` or `~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "garmin-emulator": {
      "command": "node",
      "args": [
        "/path/to/garmin-emulator-mcp/dist/index.js"
      ]
    }
  }
}
```

### Antigravity (`~/.gemini/config/mcp_config.json`)

Add to `~/.gemini/config/mcp_config.json`:

```json
{
  "mcpServers": {
    "garmin-emulator": {
      "command": "node",
      "args": [
        "/path/to/garmin-emulator-mcp/dist/index.js"
      ]
    }
  }
}
```

### OpenCode (`~/.config/opencode/opencode.jsonc`)

For OpenCode V2, add via the CLI:

```bash
opencode mcp add garmin-emulator --global -- node /path/to/garmin-emulator-mcp/dist/index.js
```

Or manually configure under `mcp.servers` in `~/.config/opencode/opencode.jsonc`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": {
    "servers": {
      "garmin-emulator": {
        "type": "local",
        "command": [
          "node",
          "/path/to/garmin-emulator-mcp/dist/index.js"
        ]
      }
    }
  }
}
```

---

## License

Apache-2.0. See [LICENSE](LICENSE).
