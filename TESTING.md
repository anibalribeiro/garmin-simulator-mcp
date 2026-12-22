# Testing and result integrity

`npm test` runs every suite in `test/*.test.ts`, several at a time. They need neither the simulator nor Garmin's SDK: devices are synthetic, and menus and dialogs are simulated from what the real simulator showed (`test/fixtures/dialogs-macos.json`). They send no mouse or keyboard input on macOS.

On Windows it also opens temporary native test windows to check executable matching, ambiguous processes, maximized/minimized geometry, foreground input guarding, native button activation, and storage-editor closure. It also reads and fills menus and dialogs in those windows. These fixtures do not operate the installed Garmin simulator or its app data.

## Live checks

`npm run test:live [-- DEVICE_ID]` runs the tools against the real simulator, on macOS or Windows. It says so and waits three seconds before it uses the mouse and keyboard, and it refuses to start while another session holds the simulator. It needs the SDK, the watch's device files and, on macOS, both permissions.

It builds two small watch faces (`test/fixtures/watchface*`) with a temporary key, then checks launching, battery and phone settings, where a long press lands, filling a dialog, background events, comparing pictures, memory, a run on a device list, always-on mode, input and menus behind a warning, and stopping. Each line is `PASS`, `FAIL` or `SKIP` with the reason. It puts back the settings it changed, and closes the simulator only if it opened it.

It passed on macOS with SDK 9.2.0 on fr970 (2026-12-22). It has not been run on Windows.

`npm run test:e2e` retains the existing live client verification. It can press a button on the active app when Screen Recording is enabled; run it only in an isolated simulator session. Its conditional skip of live captures must not be described as a successful live capture.

`npm run build:ts` rebuilds the server. Existing connected clients keep their loaded code until restarted. Use a fresh stdio client when validating a local change.

## Unit-test result contract

`run_unit_tests` now returns the raw output, a structured `summary`, exit status, signal and timeout state. Success requires:
- Exactly one SDK `RESULTS` table, `Ran N test(s)` count and terminal summary.
- At least one executed test and one named table result per executed test.
- Consistent passed/failed/error counts, no duplicate names and no conflicting error/verdict output.
- Zero failed/error tests, no signal and no timeout, and exit code 0. SDK 9.3.0 ends passing runs with exit code 1; that is accepted too, and reported as `exitCodeWarning`.

Unrecognized output is incomplete, not success. If a later SDK uses a different format, add real output fixtures and corresponding parser tests before accepting it. The parser regression samples currently follow Garmin's documented output; no Mood Check-in test output has yet been obtained because its source does not compile.

## Startup reporting

`monkeydo` prints nothing when an app starts, so `run_app` watches the screen. `startupConfirmed: true` means the app was seen there, or a startup marker was printed. `launched: true` without it means the launcher is alive with no fatal output. Fatal launcher text (`Unable to connect to simulator`, `Encountered an app crash`, signature/PRG errors) fails the launch, and a launcher exit never counts as a launch.

## Storage scope

`snapshot_app_files` / `restore_app_files` only touch the simulator's documented per-app locations: `DATA/<APP>.{DAT,IDX,IMT}`, `SETTINGS/<APP>.SET`, `MEDIA/<APP>.PRG` and `[DATA/]DATA/MEDIA/OBJSTORE/<APP>/`. Container names (`DATA`, `SETTINGS`, `MEDIA`, `OBJSTORE`, …) are rejected, names are sorted for stable manifests, and restore refuses symlinks, checksums, and a directory inside simulator storage. Note that the simulator also keeps state in `GARMIN/sys.nfm`; file-level restore alone cannot reset app storage.

## Misc

- `set_glance_mode` uses `Settings > Glance Launch Mode` and honours omitted `enabled` as a toggle.
- `npm run typecheck:test` type-checks the test suite separately (`tsconfig.test.json`).
