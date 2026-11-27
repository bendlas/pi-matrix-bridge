import { describe, expect, it, vi } from 'vitest';
import { claimTransportSlot, releaseTransportSlot, type Disconnectable } from '../src/singleton.js';

const client = (name: string): Disconnectable & { name: string } => ({
  name,
  disconnect: vi.fn(async () => {}),
});

describe('claimTransportSlot', () => {
  it('registers a client when the slot is free', async () => {
    const registry = new Map<string, Disconnectable>();
    const a = client('a');
    await claimTransportSlot(registry, 'matrix', a);
    expect(registry.get('matrix')).toBe(a);
    expect(a.disconnect).not.toHaveBeenCalled();
  });

  it('disconnects the previous client before taking the slot (the reload case)', async () => {
    const registry = new Map<string, Disconnectable>();
    const old = client('old');
    const fresh = client('fresh');
    await claimTransportSlot(registry, 'matrix', old);
    await claimTransportSlot(registry, 'matrix', fresh);
    expect(old.disconnect).toHaveBeenCalledTimes(1);
    expect(fresh.disconnect).not.toHaveBeenCalled();
    expect(registry.get('matrix')).toBe(fresh);
  });

  it('is a no-op when the same client claims again', async () => {
    const registry = new Map<string, Disconnectable>();
    const a = client('a');
    await claimTransportSlot(registry, 'matrix', a);
    await claimTransportSlot(registry, 'matrix', a);
    expect(a.disconnect).not.toHaveBeenCalled();
  });

  it('replaces a client whose disconnect throws', async () => {
    const registry = new Map<string, Disconnectable>();
    const broken = client('broken');
    (broken.disconnect as unknown as () => Promise<void>) = async () => {
      throw new Error('already dead');
    };
    const fresh = client('fresh');
    await claimTransportSlot(registry, 'matrix', broken);
    await claimTransportSlot(registry, 'matrix', fresh);
    expect(registry.get('matrix')).toBe(fresh);
  });
});

describe('releaseTransportSlot', () => {
  it('only clears its own registration', async () => {
    const registry = new Map<string, Disconnectable>();
    const a = client('a');
    const b = client('b');
    await claimTransportSlot(registry, 'matrix', b);
    releaseTransportSlot(registry, 'matrix', a); // stale client shutting down late
    expect(registry.get('matrix')).toBe(b);
    releaseTransportSlot(registry, 'matrix', b);
    expect(registry.has('matrix')).toBe(false);
  });
});
