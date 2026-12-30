export interface RealtimeSyncPayload {
  type: 'sync';
  rev: number;
  actor: string;
  summary: string;
  entityType: string;
  entityId: string;
  ts: string;
}

export type RealtimeListener = (payload: RealtimeSyncPayload) => void;

export interface RealtimeHub {
  publish(payload: RealtimeSyncPayload): void | Promise<void>;
  subscribe?(listener: RealtimeListener): () => void;
}

/**
 * Lightweight in-memory fan-out for Node 24 SSE live push wakeup.
 * Clients treat wakeup signals as hints and catch up atomically via GET /api/v1/sync?since=<rev>.
 */
export class InMemoryRealtimeHub implements RealtimeHub {
  private readonly listeners = new Set<RealtimeListener>();

  publish(payload: RealtimeSyncPayload): void {
    for (const fn of this.listeners) {
      try {
        fn(payload);
      } catch {
        // isolate faulty subscriber
      }
    }
  }

  subscribe(listener: RealtimeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  get clientCount(): number {
    return this.listeners.size;
  }
}
