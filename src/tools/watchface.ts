import { runBridgeCommand } from "../simulator/bridge.js";
import { openDialog } from "../simulator/dialog-fields.js";
import { closeDialog, describeDialog, listDialogs, sleep, type Native, type SimulatorDialog } from "../simulator/dialogs.js";
import { noAppYet, pressMenu, usableMenu } from "../simulator/menu.js";
import { textResult, type ToolResult } from "./define.js";
import { captureSettled, openWatch, type McpToolContent } from "./shared.js";

export interface HeatMap {
  powerMode?: string;
  screenProtection?: boolean;
  burnIn?: boolean;
  luminancePercent?: number;
}

/** Reads the figures of the "Screen Burn-In Simulation" window. Leaves out what it does not show. */
export function parseHeatMap(text: string[]): HeatMap {
  const all = text.join("\n");
  const find = (label: string, value: string) => all.match(new RegExp(`${label}:\\s*(${value})`, "i"))?.[1];
  const powerMode = find("Power Mode", "\\w+"), protection = find("Screen Protection", "ON|OFF"), burnIn = find("Burn-in State", "YES|NO"), luminance = find("Luminance Usage", "[\\d.]+");
  return {
    ...(powerMode ? { powerMode } : {}),
    ...(protection ? { screenProtection: protection.toUpperCase() === "ON" } : {}),
    ...(burnIn ? { burnIn: burnIn.toUpperCase() === "YES" } : {}),
    ...(luminance ? { luminancePercent: Number(luminance) } : {}),
  };
}

/** The share of full brightness the simulator allows in low power mode, from its warning. */
export function parseLuminanceLimit(text: string[]): number | undefined {
  const limit = text.join("\n").match(/luminance exceeding ([\d.]+)%/i)?.[1];
  return limit === undefined ? undefined : Number(limit);
}

export interface MemoryUse {
  currentKb: number;
  limitKb: number;
  peakKb: number;
  objects: number;
  objectLimit: number;
  peakObjects: number;
}

/** Reads the figures of the "Active Memory" window. */
export function parseMemory(text: string[]): MemoryUse {
  const all = text.join("\n");
  const memory = all.match(/Memory Usage:\s*([\d.]+)\/([\d.]+)\s*kB/i), peak = all.match(/Peak Memory:\s*([\d.]+)\s*kB/i);
  const objects = all.match(/Object Usage:\s*(\d+)\/(\d+)/i), peakObjects = all.match(/Peak Objects:\s*(\d+)/i);
  if (!memory || !peak || !objects || !peakObjects) throw new Error("The simulator shows no memory figures. Run an app first.");
  return {
    currentKb: Number(memory[1]), limitKb: Number(memory[2]), peakKb: Number(peak[1]),
    objects: Number(objects[1]), objectLimit: Number(objects[2]), peakObjects: Number(peakObjects[1]),
  };
}

/** Reads a window of the simulator, opening it if needed. One that was already open stays open. */
async function readWindow<T>(title: string, menuPath: string[], parse: (text: string[]) => T, complete: (value: T) => boolean, run: Native): Promise<T> {
  const find = async () => (await listDialogs(run)).find((dialog) => dialog.title === title);
  const already = await find();
  const dialog = already ?? await openDialog(menuPath, run);
  try {
    let latest: SimulatorDialog | undefined = dialog;
    // Its figures can come a moment after the window.
    for (let i = 0; i < 10 && latest; i++) {
      try {
        const value = parse(latest.text);
        if (complete(value) || i === 9) return value;
      } catch (error) {
        if (i === 9) throw error;
      }
      await sleep(100);
      latest = await find();
    }
    throw new Error(`The "${title}" window closed before it could be read.`);
  } finally {
    if (!already) await closeDialog(dialog, run);
  }
}

/** Tool handler: get_memory_usage */
export async function handleMemoryUsage(run: Native = runBridgeCommand): Promise<ToolResult> {
  try {
    const memory = await readWindow("Active Memory", ["File", "View Memory"], parseMemory, () => true, run);
    return textResult(JSON.stringify({ ...memory, peakPercent: Math.round(memory.peakKb / memory.limitKb * 100) }));
  } catch (error) {
    return textResult(`Failed to read memory use: ${error instanceof Error ? error.message : error}`, true);
  }
}

const MODES = ["Settings", "Display Mode"];
const HEAT_MAP = "Screen Burn-In Simulation";

/** Tool handler: check_always_on */
export async function handleCheckAlwaysOn(
  args: { observe_ms?: number; device_id?: string },
  { run = runBridgeCommand, open = openWatch }: { run?: Native; open?: typeof openWatch } = {}
): Promise<ToolResult> {
  try {
    const menu = await usableMenu(run);
    const modes = menu.filter((item) => item.path.length === 3 && MODES.every((title, i) => item.path[i] === title));
    const alwaysOn = modes.find((item) => item.path[2] === "Always-On");
    if (!alwaysOn?.enabled) {
      if (noAppYet(menu)) throw new Error("No app is running, so the simulator does not show what this watch can do. Start one with run_app.");
      return textResult(JSON.stringify({ supported: false, reason: "This watch has no always-on display mode in the simulator." }));
    }
    const previous = modes.find((item) => item.checked)?.path ?? [...MODES, "High Power"];
    const before = await listDialogs(run);
    const added = async () => (await listDialogs(run)).filter((dialog) => !before.some((old) => old.title === dialog.title && old.text.join() === dialog.text.join()));

    let picture: McpToolContent[] = [];
    let report: Record<string, unknown>;
    let restored = false, screenOff = false;
    try {
      await pressMenu(alwaysOn.path, { checked: true }, run);
      // Before anything else: too bright a face makes the simulator switch the screen off.
      picture = await open(args.device_id).then((watch) => captureSettled(watch, undefined, { minMs: 0 }))
        .catch((error: Error) => [{ type: "text", text: `No screenshot: ${error.message}` }]);

      const isWarning = ({ text }: SimulatorDialog) => parseLuminanceLimit(text) !== undefined;
      const deadline = performance.now() + (args.observe_ms ?? 3000);
      let warned = (await added()).find(isWarning);
      while (!warned && performance.now() < deadline) {
        await sleep(100);
        warned = (await added()).find(isWarning);
      }
      screenOff = Boolean(warned);
      // A warning comes with the heat map; it also blocks the menu, so it goes first.
      if (warned) await closeDialog(warned, run);
      const heatMap = await readWindow(HEAT_MAP, ["File", "View Screen Heat Map"], parseHeatMap, ({ burnIn, luminancePercent }) => burnIn !== undefined && luminancePercent !== undefined, run);

      // With no app running the simulator says "no burn-in" too, but gives no luminance.
      const known = heatMap.burnIn === true || (heatMap.burnIn === false && heatMap.luminancePercent !== undefined);
      report = {
        supported: true,
        ...(known ? { passed: !heatMap.burnIn && !warned } : warned ? { passed: false } : { reason: "The heat map shows no burn-in state with a luminance figure, so there is no result. Is an app running? Start one with run_app." }),
        ...(known ? { burnIn: heatMap.burnIn } : {}),
        luminancePercent: heatMap.luminancePercent,
        limitPercent: warned && parseLuminanceLimit(warned.text),
        warning: warned?.text.join(" "),
      };
    } finally {
      for (const dialog of await added().catch(() => [])) await closeDialog(dialog, run).catch(() => {});
      restored = await pressMenu(previous, { checked: true }, run).then(({ item }) => item.checked, () => false);
    }
    const left = restored ? "" : `The display mode could not be put back to ${previous[2]}.` +
      (await listDialogs(run)).map((dialog) => ` Open: ${describeDialog(dialog)}.`).join("");
    const note = [screenOff ? "The simulator switched the screen off because of the warning, so the picture can be black." : "", left].filter(Boolean).join(" ");
    return { content: [{ type: "text", text: JSON.stringify({ ...report, restored, note: note || undefined }) }, ...picture] };
  } catch (error) {
    return textResult(`Failed to check always-on mode: ${error instanceof Error ? error.message : error}`, true);
  }
}
