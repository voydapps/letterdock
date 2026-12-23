// A TCP relay in front of a fake server that can slow the bytes down or swallow them (the connection
// stays open, as on a network that is gone without a word). TLS goes through it untouched.
import { connect, createServer, type AddressInfo, type Socket } from 'node:net';

export interface SlowProxy {
  port: number;
  /** Bytes per tick (20 ms) in each direction. Infinity = as fast as possible, 0 = silence. */
  rate: number;
  /** Bytes that went through (both directions). */
  moved: number;
  connections: number;
  close(): Promise<void>;
}

export async function startSlowProxy(port: number): Promise<SlowProxy> {
  const sockets = new Set<Socket>();
  const p: SlowProxy = { port: 0, rate: Infinity, moved: 0, connections: 0, close: async () => undefined };
  const pipe = (from: Socket, to: Socket) => {
    let queue: Buffer[] = [];
    let timer: NodeJS.Timeout | null = null;
    const pump = () => {
      timer = null;
      let left = p.rate;
      while (queue.length > 0 && left > 0) {
        const b = queue.shift()!;
        const part = b.length <= left ? b : b.subarray(0, left);
        if (part.length < b.length) queue.unshift(b.subarray(part.length));
        left -= part.length;
        p.moved += part.length;
        to.write(part);
      }
      if (queue.length > 0) {
        from.pause(); // the sender feels the slow line
        timer = setTimeout(pump, 20);
      } else from.resume();
    };
    from.on('data', (b) => {
      queue.push(b);
      if (!timer) pump();
    });
    from.on('error', () => undefined);
    from.on('close', () => {
      if (timer) clearTimeout(timer);
      queue = [];
      sockets.delete(from);
      to.destroy();
    });
  };
  const server = createServer((c) => {
    p.connections++;
    const s = connect(port, '127.0.0.1');
    sockets.add(c);
    sockets.add(s);
    pipe(c, s);
    pipe(s, c);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  p.port = (server.address() as AddressInfo).port;
  p.close = () =>
    new Promise((r) => {
      for (const s of sockets) s.destroy();
      server.close(() => r());
    });
  return p;
}
