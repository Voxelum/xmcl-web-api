// deno-lint-ignore-file no-explicit-any
// Minimal Cloudflare Workers runtime types we use. denoflare provides fuller
// definitions, but declaring just what we need keeps this self-contained and
// checkable with `deno check`.

export interface DurableObjectId {
  toString(): string;
}

export interface DurableObjectStub {
  fetch(request: Request): Promise<Response>;
}

export interface DurableObjectNamespace {
  idFromName(name: string): DurableObjectId;
  get(id: DurableObjectId): DurableObjectStub;
}

export interface DurableObjectState {
  readonly id: DurableObjectId;
  readonly storage: {
    get<T>(key: string): Promise<T | undefined>;
    put<T>(key: string, value: T): Promise<void>;
    setAlarm(scheduledTime: number): Promise<void>;
    deleteAlarm(): Promise<void>;
    deleteAll(): Promise<void>;
  };
  acceptWebSocket(socket: CfWebSocket, tags?: string[]): void;
  getWebSockets(tag?: string): CfWebSocket[];
  waitUntil?(promise: Promise<unknown>): void;
}

/** Cloudflare's server-side WebSocket (superset of the DOM WebSocket). */
export interface CfWebSocket {
  readonly readyState: number;
  accept(): void;
  addEventListener(
    type: "message",
    listener: (event: MessageEvent) => void,
  ): void;
  addEventListener(type: "close" | "error", listener: () => void): void;
  send(message: string | ArrayBuffer | ArrayBufferView): void;
  close(code?: number, reason?: string): void;
  serializeAttachment(value: unknown): void;
  deserializeAttachment<T>(): T | null;
}

export interface CfWebSocketPair {
  0: CfWebSocket;
  1: CfWebSocket;
}

export interface ResponseInitWithWebSocket extends ResponseInit {
  webSocket?: CfWebSocket;
}

export interface D1PreparedStatement {
  bind(...values: unknown[]): D1PreparedStatement;
  first<T = Record<string, unknown>>(colName?: string): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<{ success: boolean; meta?: Record<string, unknown> }>;
}

export interface D1Database {
  prepare(query: string): D1PreparedStatement;
  exec?(query: string): Promise<unknown>;
}

export interface ExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
  passThroughOnException(): void;
  // deno-lint-ignore no-explicit-any
  props: any;
}

export interface ScheduledController {
  readonly scheduledTime: number;
  readonly cron: string;
}

declare global {
  // Provided by the Cloudflare runtime (and denoflare's shim).
  const WebSocketPair: { new (): CfWebSocketPair };
}
