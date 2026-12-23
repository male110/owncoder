import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

// stdout can also contain startup diagnostics. Never interpret them as IPC.
const prefix = "@owncoder/1:";
const limit = 64 * 1024 * 1024;
export const pushChannels = new Set(["chat:event", "pty:data", "pty:exit", "terminal:context", "ask:request", "security:dangerousCommandRequest"]);
export type Packet =
  | { type: "ready"; version: string }
  | { type: "invoke" | "send"; id: number; channel: string; args: unknown[] }
  | { type: "event"; channel: string; value: unknown }
  | { type: "reply"; id: number; value?: unknown; error?: string };

export function writePacket(output: Writable, packet: Packet) {
  const data = JSON.stringify(packet, (_, value) => value instanceof Uint8Array
    ? { $owncoderBytes: Buffer.from(value).toString("base64") } : value);
  if (Buffer.byteLength(data) + output.writableLength > limit) throw new Error("SSH message buffer exceeded");
  output.write("\n" + prefix + data + "\n");
}

export function readPackets(input: Readable, receive: (packet: Packet) => void, fail: (error: Error) => void) {
  let pending = 0;
  input.on("data", chunk => {
    const end = chunk.lastIndexOf(10);
    pending = end < 0 ? pending + chunk.length : chunk.length - end - 1;
    if (pending > limit + prefix.length) input.destroy(new Error("SSH frame too large"));
  });
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on("error", fail);
  lines.on("line", line => {
    if (!line.startsWith(prefix)) return;
    try {
      const packet = JSON.parse(line.slice(prefix.length), (_, value) =>
        value && typeof value.$owncoderBytes === "string" && Object.keys(value).length === 1
          ? new Uint8Array(Buffer.from(value.$owncoderBytes, "base64")) : value);
      receive(packet);
    } catch (cause) {
      fail(new Error("Invalid OwnCoder SSH frame", { cause }));
    }
  });
}

export class WorkspaceLink {
  private sequence = 0;
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  private closed = false;
  constructor(private output: Writable, private push: (channel: string, value: unknown) => void) {}

  invoke(channel: string, args: unknown[]) {
    return new Promise<unknown>((resolve, reject) => {
      if (this.closed) throw new Error("SSH disconnected");
      const id = ++this.sequence;
      writePacket(this.output, { type: "invoke", id, channel, args });
      this.pending.set(id, { resolve, reject });
    });
  }

  send(channel: string, args: unknown[]) {
    if (!this.closed) writePacket(this.output, { type: "send", id: 0, channel, args });
  }

  receive(packet: Packet) {
    if (this.closed) return;
    if (packet.type === "event" && pushChannels.has(packet.channel)) this.push(packet.channel, packet.value);
    if (packet.type !== "reply") return;
    const request = this.pending.get(packet.id);
    this.pending.delete(packet.id);
    if (packet.error !== undefined) request?.reject(new Error(packet.error));
    else request?.resolve(packet.value);
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const request of this.pending.values()) request.reject(new Error("SSH disconnected; result unknown"));
    this.pending.clear();
    this.output.end();
  }
}
