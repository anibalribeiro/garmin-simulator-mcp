export interface SettleOptions {
  /** Time for the first change to show before looking. */
  minMs?: number;
  maxMs?: number;
  /** How long the picture must stay the same. */
  quietMs?: number;
  /** Ends the wait early once it gives a reason. */
  stopped?: () => string | undefined;
}

export interface Settled {
  settled: boolean;
  waitedMs: number;
  frame: Buffer;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Waits until the picture stops changing, or for `maxMs` if it never does. */
export async function waitForSettledScreen(
  capture: () => Promise<Buffer>,
  { minMs = 120, maxMs = 900, quietMs = 150, stopped }: SettleOptions = {}
): Promise<Settled> {
  const started = performance.now();
  const elapsed = () => performance.now() - started;
  await sleep(minMs);
  let frame = await capture();
  let unchangedSince = elapsed();
  for (;;) {
    const settled = elapsed() - unchangedSince >= quietMs;
    if (settled || elapsed() >= maxMs || stopped?.()) return { settled, waitedMs: Math.round(elapsed()), frame };
    await sleep(30);
    const next = await capture();
    if (!next.equals(frame)) unchangedSince = elapsed();
    frame = next;
  }
}

/** What is needed from the simulator to see an app arrive. */
export interface Screen {
  deviceId: string;
  title?: string;
  pixels(): Promise<Buffer>;
}

/**
 * Waits until a newly launched app shows, which takes a few seconds: the screen must differ
 * from how it looked before. A simulator that switches to another watch first shows that watch
 * idle, so its first picture only counts if it is still there after `acceptAfterMs`.
 */
export async function waitForApp(
  open: () => Promise<Screen>,
  deviceId: string,
  before: { title?: string; pixels: Buffer } | undefined,
  cancelled: () => boolean,
  acceptAfterMs = 1500
): Promise<boolean> {
  let idle = before;
  let acceptAt = Infinity;
  while (!cancelled()) {
    const seen = await open().then(async (screen) => ({ ...screen, pixels: await screen.pixels() })).catch(() => undefined);
    if (seen?.deviceId === deviceId) {
      if (!idle || seen.title !== idle.title) {
        idle = seen;
        acceptAt = performance.now() + acceptAfterMs;
      } else if (!seen.pixels.equals(idle.pixels) || performance.now() >= acceptAt) {
        return true;
      }
    }
    await sleep(50);
  }
  return false;
}
