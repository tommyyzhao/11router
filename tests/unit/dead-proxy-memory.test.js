// A non-strict proxy that drops packets cost every request the full connect timeout before the
// direct fallback. These tests count dials to the proxy over real loopback sockets; only the
// connect timeout is shortened, and `down` stands in for dropped SYNs on a given port.
import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";
import http from "node:http";
import net from "node:net";

const net_ = vi.hoisted(() => ({ down: new Set(), dials: {} }));

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal();
  class ProxyAgent extends actual.ProxyAgent {
    constructor(o) {
      const factory = o.clientFactory || ((origin, opts) => new actual.Pool(origin, opts));
      super({
        ...o,
        proxyTls: { timeout: 200 },
        requestTls: { ...o.requestTls, timeout: 200 },
        clientFactory: (origin, opts) => factory(origin, {
          ...opts,
          connect: (p, cb) => {
            net_.dials[p.port] = (net_.dials[p.port] || 0) + 1;
            if (!net_.down.has(Number(p.port))) return opts.connect(p, cb);
            setTimeout(() => cb(Object.assign(new Error("Connect Timeout Error"), { code: "UND_ERR_CONNECT_TIMEOUT" })), 20);
          },
        }),
      });
    }
  }
  return { ...actual, ProxyAgent };
});

const { proxyAwareFetch, resetDirectDispatchersForTests } = await import("../../open-sse/utils/proxyFetch.js");

const open = [];
const listen = (server) => new Promise((resolve) => {
  const sockets = new Set();
  server.on("connection", (s) => { sockets.add(s); server.hits = (server.hits || 0) + 1; s.on("error", () => {}); });
  server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  open.push(() => { sockets.forEach((s) => s.destroy()); server.close(); });
});
/** CONNECT proxy; `reply` overrides the tunnel with a status line. */
async function connectProxy(reply) {
  const server = http.createServer();
  server.on("connect", (req, client, head) => {
    client.on("error", () => {});
    if (reply) return client.end(`HTTP/1.1 ${reply}\r\n\r\n`);
    const [host, port] = req.url.split(":");
    const upstream = net.connect(Number(port), host, () => {
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on("error", () => client.destroy());
    open.push(() => { upstream.destroy(); client.destroy(); });
  });
  const port = await listen(server);
  return { server, port, url: `http://127.0.0.1:${port}` };
}

const target = http.createServer((req, res) => res.end("ok"));
const targetUrl = `http://127.0.0.1:${await listen(target)}/`;
const via = (url, extra) => ({ connectionProxyEnabled: true, connectionProxyUrl: url, ...extra });
const get = (proxy, options, url = targetUrl) => proxyAwareFetch(url, options, proxy).then((r) => r.text());
const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
let clock = 0;
const realNow = Date.now.bind(Date);
vi.spyOn(Date, "now").mockImplementation(() => realNow() + clock);

beforeEach(() => { resetDirectDispatchersForTests(); net_.down.clear(); net_.dials = {}; warn.mockClear(); clock = 0; });
afterAll(() => { open.forEach((close) => close()); vi.restoreAllMocks(); });

describe("dead non-strict proxy is remembered", () => {
  it("is dialled once, then skipped with the usual fallback warning; a healthy proxy is unaffected", async () => {
    const dead = await connectProxy();
    const alive = await connectProxy();
    net_.down.add(dead.port);
    for (let i = 0; i < 3; i++) expect(await get(via(dead.url))).toBe("ok");
    expect(net_.dials[dead.port]).toBe(1);
    expect(warn.mock.calls.filter((c) => c[0].startsWith("[ProxyFetch] Proxy failed, falling back to direct:"))).toHaveLength(3);
    expect(await get(via(alive.url))).toBe("ok");
    expect(alive.server.hits).toBe(1);
  });

  it("keys on host and port, not credentials, and never logs them", async () => {
    const dead = await connectProxy();
    net_.down.add(dead.port);
    await get(via(`http://user:secret@127.0.0.1:${dead.port}`));
    await get(via(`http://other:secret2@127.0.0.1:${dead.port}`));
    expect(net_.dials[dead.port]).toBe(1);
    expect(warn.mock.calls.join()).not.toContain("secret");
  });

  it("strictProxy always dials and never goes direct, even when the proxy is marked", async () => {
    const dead = await connectProxy();
    net_.down.add(dead.port);
    await get(via(dead.url));
    const before = target.hits;
    for (let i = 0; i < 2; i++) await expect(get(via(dead.url, { strictProxy: true }))).rejects.toThrow("strictProxy=true");
    expect(net_.dials[dead.port]).toBe(3);
    expect(target.hits).toBe(before);
  });

  it("lets one request of 20 probe after the TTL, and uses the proxy again once it recovers", async () => {
    const proxy = await connectProxy();
    net_.down.add(proxy.port);
    await get(via(proxy.url));
    clock = 31_000;
    await Promise.all(Array.from({ length: 20 }, () => get(via(proxy.url))));
    expect(net_.dials[proxy.port]).toBe(2);
    net_.down.delete(proxy.port);
    clock = 62_000;
    await get(via(proxy.url));
    expect(proxy.server.hits).toBe(1);
    await get(via(proxy.url));
    expect(warn.mock.calls).toHaveLength(21);
  });

  it("forgets a mark that sat idle for a whole further TTL", async () => {
    const proxy = await connectProxy();
    net_.down.add(proxy.port);
    await get(via(proxy.url));
    net_.down.clear();
    clock = 3_600_000;
    await Promise.all(Array.from({ length: 5 }, () => get(via(proxy.url))));
    expect(warn.mock.calls).toHaveLength(1);
  });

  it.each(["https", "socks5"])("marks a real %s proxy that accepts but never completes its handshake", async (scheme) => {
    const hung = net.createServer();
    const port = await listen(hung);
    for (let i = 0; i < 3; i++) expect(await get(via(`${scheme}://localhost:${port}`))).toBe("ok");
    expect(hung.hits).toBe(1);
  });

  it.each(["407 Proxy Authentication Required", "502 Bad Gateway"])("does not mark on a %s reply", async (reply) => {
    const proxy = await connectProxy(reply);
    for (let i = 0; i < 2; i++) await get(via(proxy.url));
    expect(proxy.server.hits).toBeGreaterThanOrEqual(2);
    expect(warn.mock.calls.join()).not.toContain("recently");
  });

  it("does not mark a working proxy when the target behind it times out", async () => {
    const proxy = await connectProxy();
    const hung = net.createServer();
    const url = `https://127.0.0.1:${await listen(hung)}/`;
    await expect(get(via(proxy.url, { strictProxy: true }), {}, url)).rejects.toThrow("strictProxy=true");
    await get(via(proxy.url));
    expect(warn.mock.calls.join()).not.toContain("recently");
    expect(proxy.server.hits).toBe(2);
  });

  it("does not mark when the client aborts", async () => {
    const proxy = await connectProxy();
    const silent = http.createServer(() => {});
    const url = `http://127.0.0.1:${await listen(silent)}/`;
    await expect(get(via(proxy.url, { strictProxy: true }), { signal: AbortSignal.timeout(100) }, url)).rejects.toThrow();
    await get(via(proxy.url));
    expect(warn.mock.calls).toHaveLength(0);
  });
});
