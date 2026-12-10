declare module "ssh2/lib/client.js" {
  import type { EventEmitter } from "node:events";

  export interface Ssh2ClientStream extends EventEmitter {
    stderr: EventEmitter;
    end(data?: Buffer | string): void;
  }

  export default class Client extends EventEmitter {
    connect(config: Record<string, unknown>): this;
    exec(
      command: string,
      callback: (err: Error | undefined, stream: Ssh2ClientStream) => void,
    ): void;
    end(): this;
    destroy(): this;
  }
}
