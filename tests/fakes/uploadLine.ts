// One upload line that every connection of the PC shares: what is sent waits in one queue, as in a router.
// When something fills it, a small command on another connection waits behind all of that. Answers come at once.
import { connect, createServer, type AddressInfo, type Server, type Socket } from 'node:net';

export class UploadLine {
  private queue: { data: Buffer; to: Socket | null }[] = [];
  private waiting = 0;
  private due = 0;
  private readonly sockets = new Set<Socket>();
  private readonly servers: Server[] = [];
  private readonly timer: ReturnType<typeof setInterval>;
  private last = performance.now();
  /** The line is dead: nothing goes through in either direction, and no connection is told. */
  dead = false;
  connections = 0;

  /** `waitMs`: a full queue takes this long; more is not taken from the programs until there is room. */
  constructor(private readonly bytesPerMs: number, private readonly waitMs: number) {
    this.timer = setInterval(() => this.move(), 10);
  }

  private get room(): boolean {
    return this.waiting < this.bytesPerMs * this.waitMs;
  }

  private move(): void {
    const now = performance.now();
    this.due = this.dead || this.queue.length === 0 ? 0 : this.due + (now - this.last) * this.bytesPerMs;
    this.last = now;
    while (this.queue.length > 0 && this.due >= this.queue[0]!.data.length) {
      const { data, to } = this.queue.shift()!;
      this.due -= data.length;
      this.waiting -= data.length;
      if (to && !to.destroyed) to.write(data);
    }
    if (this.room) for (const s of this.sockets) if (s.isPaused()) s.resume();
  }

  private put(data: Buffer, to: Socket | null): void {
    for (let i = 0; i < data.length; i += 1400) this.queue.push({ data: data.subarray(i, i + 1400), to });
    this.waiting += data.length;
  }

  /** Another program keeps the queue full until the returned function is called. */
  fill(): () => void {
    const t = setInterval(() => {
      while (this.room) this.put(Buffer.alloc(1400), null);
    }, 5);
    return () => clearInterval(t);
  }

  /** The port of a relay to this server over the line. */
  async to(port: number): Promise<number> {
    const server = createServer((c) => {
      this.connections++;
      const s = connect(port, '127.0.0.1');
      this.sockets.add(c);
      c.on('data', (b) => {
        this.put(b, s);
        if (!this.room) c.pause();
      });
      s.on('data', (b) => void (this.dead || c.write(b)));
      for (const [a, b] of [[c, s], [s, c]] as const) {
        a.on('error', () => undefined);
        a.on('close', () => {
          this.sockets.delete(c);
          b.destroy();
        });
      }
    });
    this.servers.push(server);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    return (server.address() as AddressInfo).port;
  }

  async close(): Promise<void> {
    clearInterval(this.timer);
    for (const s of this.sockets) s.destroy();
    await Promise.all(this.servers.map((s) => new Promise((r) => s.close(r))));
  }
}
