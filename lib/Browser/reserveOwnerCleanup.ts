/**
 * The `process.on("exit")` wiring for the reserve-owned noVNC marker and unit.
 *
 * `bin/x/reserve.ts` uses this to keep the exit path in one testable unit:
 * the marker is cleared, and the noVNC unit is stopped only when this run
 * started it.
 */

export type ReserveOwnerCleanupOptions = {
  /** Clear the reserve owner marker. */
  clearOwner: () => void;
  /** Whether this run started the noVNC unit. */
  shouldStopUnit: () => boolean;
  /** Spawn a child process (the real caller uses `Bun.spawn`). */
  spawn: (cmd: readonly string[]) => void;
  /** Register the exit handler with the host process. */
  onExit: (handler: () => void) => void;
};

export const registerReserveOwnerCleanup = (
  options: ReserveOwnerCleanupOptions,
): void => {
  options.onExit(() => {
    options.clearOwner();
    if (options.shouldStopUnit()) {
      options.spawn(["systemctl", "stop", "makamujo-novnc.service"]);
    }
  });
};
