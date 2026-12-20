/**
 * Which scenes' scripts are being read right now (scriptReady.ts), in this process: the cards show it,
 * and a click on Generate waits for the result instead of paying for a second reading. No imports, so
 * the studio's view can use it without an import cycle.
 */
/** A reading never holds a click longer than this. */
const MAX_WAIT_MS = 90_000;

const tracker = () => {
  const inFlight = new Map<string, Promise<void>>();
  return {
  /** Marks the scenes as being read; call the returned function when done. */
  start(sceneIds: readonly string[]): () => void {
    let finish = (): void => undefined;
    const promise = new Promise<void>((resolve) => {
      finish = resolve;
    });
    for (const id of sceneIds) inFlight.set(id, promise);
    return () => {
      for (const id of sceneIds) if (inFlight.get(id) === promise) inFlight.delete(id);
      finish();
    };
  },
  has: (sceneId: string): boolean => inFlight.has(sceneId),
  async wait(sceneId: string): Promise<void> {
    const promise = inFlight.get(sceneId);
    if (!promise) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([promise, new Promise<void>((resolve) => (timer = setTimeout(resolve, MAX_WAIT_MS)))]);
    clearTimeout(timer);
  },
  };
};

export const reading = tracker();
/** The same for scenes whose venue, look and costume ideas are being made (ideas.ts). */
export const thinking = tracker();
