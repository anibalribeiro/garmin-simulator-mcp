# Reliability and testing tools: design

Approved in conversation on 2026-12-22, with one addition: Windows gets the fixes and the new tools from the start.

## Why

Coding agents use this server to test Garmin watch faces and apps unattended, often from several sessions sharing one simulator. Today it can report success when nothing happened, act on the wrong watch, or click outside the simulator. New testing tools are only worth having if their answers can be trusted, so reliability comes first.

## Goals

1. Fix every bug in the table below, each with a regression test.
2. Make common actions faster.
3. Add tools that test what matters for watch faces and apps.
4. Support macOS and Windows equally.

**Non-goals:** a rewrite; support for Linux; publishing to npm; editing FIT files; the simulator's profiler and BLE/ANT hardware settings.

**Would make this a failure:** a tool that says `ok` without checking; breaking the 25 existing tool names; Windows code described as verified when it was only compiled.

## Approaches

- **Improve in place (chosen).** Keeps working device metadata, coordinate and Windows code. Fixes ship before features.
- **Add tools on top of the current code.** Quickest, but every new tool would inherit the false successes.
- **Rewrite around a shared core with the Zepp server.** The two simulators are driven in unrelated ways, so little would be shared.

## Bugs to fix

| # | Bug | Required behaviour |
|---|---|---|
| 1 | `stop_app` and test timeouts kill only the wrapper script; Java and `shell` keep running | The whole process tree ends, and `stop_app` also closes the app in the simulator |
| 2 | After `run_app` on another device, later calls use the old device's layout | The last device run or selected is active; the watch named in the simulator window title wins |
| 3 | Taps outside the display click elsewhere on the desktop | Rejected before any input. Unflagged fractions such as (0.5, 0.5) are rejected with a hint to pass `normalized` |
| 4 | On macOS, input is sent even if another app is in front | Input is sent only when the simulator is really the target, as Windows already does |
| 5 | Parallel tool calls interleave | Simulator actions run one at a time; `stop_app` can still interrupt |
| 6 | Several sessions drive one simulator at once | One session holds it at a time; others are told who has it |
| 7 | Menu actions blocked by a dialog report `ok: true` | Checkable items are read back; open dialogs are reported with their text |
| 8 | "Connected" selects "Not Connected"; a match inside a submenu presses its parent | Exact match first, then a unique partial match, otherwise an error listing the candidates |
| 9 | `inspect_ui` returns the macOS Apple menu, including recent files; `act_on_ui` can press "Shut Down" | Only the simulator's own menus are visible or usable |
| 10 | Starting through the npm `bin` link exits silently | The server starts |
| 11 | Log lines split across chunks; `°` is garbled; builds evict app logs | Whole UTF-8 lines; build output has its own buffer |
| 12 | Relative build paths resolve against the server's folder | They resolve against `project_dir` |
| 13 | `terminate_simulator` reports failure when the simulator did close | It reports what happened |
| 14 | SDK 9.10 sorts below 9.2 | Numeric version order |
| 15 | A failed snapshot leaves a folder that blocks the retry | Nothing is left behind |
| 16 | Unit tests start while an app launcher is still attached | The launcher is stopped first |
| 17 | On Windows, PowerShell output is not UTF-8, so names such as "Forerunner®" are at risk | UTF-8 both ways |
| 18 | `set_glance_mode` toggles from a settings file that can be stale | It reads the menu's check mark |

Housekeeping: no high or critical `npm audit` findings, README licence matches `LICENSE` (Apache-2.0), one version number.

## Speed

- One long-lived native helper per server instead of a process per call. This matters most on Windows, where each call compiles C# again.
- After input, wait until the screen settles (at most 900 ms) instead of a fixed delay. An explicit `wait_ms` is still honoured.
- One-pass screenshot crop (117 ms to 63 ms in the review's measurement).
- `list_devices` returns under 16,000 characters for all 176 installed devices (54,835 today).

## New tools

| Tool | What the agent gets |
|---|---|
| `get_simulator_settings`, `set_simulator_settings` | Battery, charging, units, clock format, language, phone connection, notifications, display mode, sleep mode, do not disturb, touch. Every write is read back |
| `edit_simulator_dialog` | Fills any simulator dialog by its visible labels: weather, position, time, activity monitor, alarms, goals, phone messages |
| `check_always_on` | Burn-in yes or no, luminance %, the limit, any warning text, and a screenshot; then restores the display mode |
| `get_memory_usage` | Current and peak memory, limit, object counts |
| `trigger_background_event` | Fires temporal, sleep, wake, goal and similar events |
| `wait_for` | Waits for log text, a screen change, or a settled screen |
| `compare_screenshot` | Difference % against a baseline, a diff image, regions to ignore |
| `run_test_scenario` | Steps and assertions, stops at the first failure, saves a report with evidence |
| `test_on_devices` | Builds, runs and captures across a list of watches, with a contact sheet |

`build_app` also gains `unit_test` and returns compiler errors as file, line and message.

## Evidence from the live simulator (SDK 9.2.0, macOS, fr970)

- Garmin's Analog sample in Always-On mode: warning dialog "display luminance exceeding 10% of maximum display luminance in low power mode"; heat map window text "Burn-in State: YES", "Luminance Usage: 18.17%".
- Setting "Battery Percentage" to 15 and pressing OK made the watch face show 15%.
- Menu check marks are readable. Dialog labels sit on the same row as their field, or directly above it.
- A menu press straight after closing a dialog can be ignored, so writes must be read back and retried.
- Once a menu is used behind a warning, macOS greys out every item, and they stay grey for up to a second after the warning closes.
- A dialog field can show a value the simulator then limits or drops: at most 20 notifications, and "Days Remaining" always stays 5.
- `File > Kill App` ends the app, and its launcher then exits by itself with code 0.

## Windows verification

There is no Windows machine in this workflow, so Windows is covered in two layers:

1. **GitHub's Windows runners** run every suite, including native tests against a fake simulator window with real menus and dialogs.
2. **`npm run test:live`** runs the same checks against the real Garmin simulator on either platform. Until someone runs it on Windows, the README says the new tools are tested on Windows against the fake simulator only.

## Left to the builder

File layout inside `src/`, internal types, and wording of messages, as long as errors say what happened and what to do next.
