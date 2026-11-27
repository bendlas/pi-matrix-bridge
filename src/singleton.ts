/**
 * Per-process singleton for a connected transport client.
 *
 * The PID lock file cannot do this job: after a `/reload` the extension module is
 * fresh but the process, the PID and the global instance id are unchanged, so a
 * second Matrix client is created while the previous one still syncs. Two clients
 * sharing one device and one crypto store fight over the account: one-time-key
 * ids are regenerated and re-uploaded with new key material, the server rejects
 * them with "already exists", and nobody can decrypt anything.
 *
 * Taking ownership means: stop whatever client is already registered, then
 * register the new one. A stale registration (client already stopped) is simply
 * replaced.
 */
export interface Disconnectable {
  disconnect: () => Promise<void>;
}

export async function claimTransportSlot<T extends Disconnectable>(
  registry: Map<string, T>,
  key: string,
  next: T,
  onReplace?: (previous: T) => void
): Promise<void> {
  const previous = registry.get(key);
  if (previous && previous !== next) {
    onReplace?.(previous);
    try {
      await previous.disconnect();
    } catch {
      // A half-dead client must not block the new one.
    }
  }
  registry.set(key, next);
}

/** Remove a registration, but only if it still points at this client. */
export function releaseTransportSlot<T extends Disconnectable>(
  registry: Map<string, T>,
  key: string,
  current: T
): void {
  if (registry.get(key) === current) registry.delete(key);
}
