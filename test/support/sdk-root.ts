import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import sharp from "sharp";

const windows = process.platform === "win32";

/** Synthetic devices. Never copy Garmin's own device files into this repository. */
const DEVICES = {
  testround: {
    bezel: { width: 713, height: 921 },
    simulator: {
      image: "testround.png",
      display: {
        isTouch: true,
        shape: "round",
        location: { x: 134, y: 221, width: 454, height: 454 },
        behaviors: [{ gesture: "swipeRight", id: "onBack", maxDistToEdge: 81, maxSwipeDuration: 250, minSwipeDeltaX: 90, minSwipeDeltaY: 90 }],
      },
      keys: [
        { id: "enter", behavior: "onSelect", location: { x: 608, y: 228, width: 93, height: 102 } },
        { id: "up", behavior: "previousPage", location: { x: 5, y: 397, width: 61, height: 110 } },
        { id: "menu", behavior: "onMenu", location: { x: 5, y: 397, width: 61, height: 110 }, isHold: true },
        { id: "down", behavior: "nextPage", location: { x: 31, y: 573, width: 80, height: 90 } },
        { id: "esc", behavior: "onBack", location: { x: 598, y: 570, width: 85, height: 95 } },
      ],
    },
    compiler: { displayName: "Test Round®", deviceFamily: "round-454x454", displayType: "amoled", worldWidePartNumber: "000-T0001-00" },
  },
  testsquare: {
    bezel: { width: 400, height: 500 },
    simulator: {
      image: "testsquare.png",
      display: { isTouch: false, shape: "rectangle", location: { x: 80, y: 130, width: 240, height: 240 } },
      keys: [
        { id: "enter", behavior: "onSelect", location: { x: 350, y: 100, width: 40, height: 60 } },
        { id: "esc", behavior: "onBack", location: { x: 350, y: 300, width: 40, height: 60 } },
      ],
    },
    compiler: { displayName: "Test Square", deviceFamily: "rectangle-240x240", displayType: "mip", hardwarePartNumber: "000-T0002-00" },
  },
};

/** A throwaway Connect IQ folder, so tests run on machines without Garmin's SDK. */
export async function createSdkRoot(options: { sdkVersions?: string[] } = {}): Promise<{ root: string; cleanup(): Promise<void> }> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "garmin-sdk-root-"));
  for (const [id, device] of Object.entries(DEVICES)) {
    const folder = path.join(root, "Devices", id);
    await fs.mkdir(folder, { recursive: true });
    await fs.writeFile(path.join(folder, "simulator.json"), JSON.stringify(device.simulator));
    await fs.writeFile(path.join(folder, "compiler.json"), JSON.stringify({ deviceId: id, ...device.compiler }));
    await sharp({ create: { ...device.bezel, channels: 3, background: "#202020" } }).png().toFile(path.join(folder, `${id}.png`));
  }
  for (const version of options.sdkVersions ?? ["9.2.0"]) {
    const bin = path.join(root, "Sdks", `connectiq-sdk-${windows ? "win" : "mac"}-${version}`, "bin");
    await fs.mkdir(bin, { recursive: true });
    if (windows) {
      for (const name of ["simulator.exe", "monkeyc.bat", "monkeydo.bat", "shell.exe"]) await fs.writeFile(path.join(bin, name), "");
    } else {
      await fs.mkdir(path.join(bin, "ConnectIQ.app"));
      for (const name of ["monkeyc", "monkeydo", "shell"]) await fs.writeFile(path.join(bin, name), '#!/bin/bash\necho "ARGS $@"\n', { mode: 0o755 });
    }
  }
  await fs.writeFile(path.join(root, "simulator.ini"), "LastUsedDevice=testround\nWindowX=10\nWindowWidth=713\nWindowHeight=977\nGlance=0\n");
  return { root, cleanup: () => fs.rm(root, { recursive: true, force: true }) };
}
