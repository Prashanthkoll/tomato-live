import { EventEmitter } from "node:events";

export interface TrackingEvent {
  type: "snapshot" | "status" | "location" | "eta" | "offer" | "ping";
  orderId: string;
  timestamp: string;
  data: Record<string, unknown>;
}

/**
 * Lightweight in-process pub/sub bus for SSE order tracking.
 * Each order gets its own channel key `order:<id>`.
 */
export class TrackingEventBus {
  private readonly emitter = new EventEmitter();

  constructor() {
    // Allow many concurrent SSE subscribers (e.g. load tests with 300+ streams).
    this.emitter.setMaxListeners(0);
  }

  publish(event: TrackingEvent): void {
    this.emitter.emit(`order:${event.orderId}`, event);
  }

  subscribe(orderId: string, listener: (event: TrackingEvent) => void): () => void {
    const channel = `order:${orderId}`;
    this.emitter.on(channel, listener);
    return () => {
      this.emitter.off(channel, listener);
    };
  }

  subscriberCount(orderId: string): number {
    return this.emitter.listenerCount(`order:${orderId}`);
  }
}
