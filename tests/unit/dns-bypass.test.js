import { describe, it, expect, vi, beforeAll, beforeEach, afterAll } from "vitest";
import dgram from "dgram";
import dns from "dns";
import https from "https";
import net from "net";
import tls from "tls";
import forge from "node-forge";

// Everything stays on loopback: Google DNS is a UDP mock, system DNS is stubbed and port 443
// is rewritten to a local TLS server whose CA only this process trusts.
const HOST = "api2.cursor.sh";
const DEAD_IP = "127.0.0.2"; // nothing listens here: refused on Linux, silent on macOS
const real = {
  connect: net.Socket.prototype.connect,
  setServers: dns.Resolver.prototype.setServers,
  lookup: dns.lookup,
  lookupPromise: dns.promises.lookup,
  cas: tls.getCACertificates?.("default"),
};

function selfSigned(name) {
  const keys = forge.pki.rsa.generateKeyPair(2048);
  const cert = forge.pki.createCertificate();
  cert.publicKey = keys.publicKey;
  cert.serialNumber = "01";
  cert.validity.notBefore = new Date(Date.now() - 86400e3);
  cert.validity.notAfter = new Date(Date.now() + 86400e3);
  cert.setSubject([{ name: "commonName", value: name }]);
  cert.setIssuer([{ name: "commonName", value: name }]);
  cert.setExtensions([{ name: "basicConstraints", cA: true }, { name: "subjectAltName", altNames: [{ type: 2, value: name }] }]);
  cert.sign(keys.privateKey, forge.md.sha256.create());
  return { key: forge.pki.privateKeyToPem(keys.privateKey), cert: forge.pki.certificateToPem(cert) };
}

let answer; // what the mock Google DNS returns: a list of addresses, "silent" or "nxdomain"
let hosts; // address in the stubbed /etc/hosts + system DNS
let queries, connections, requests;
let handler;

const dnsServer = dgram.createSocket("udp4", (q, from) => {
  queries++;
  if (answer === "silent") return;
  const ips = answer === "nxdomain" ? [] : answer;
  const head = Buffer.from(q.subarray(0, 12));
  head.writeUInt16BE(answer === "nxdomain" ? 0x8183 : 0x8180, 2);
  head.writeUInt16BE(ips.length, 6);
  head.writeUInt32BE(0, 8);
  const question = q.subarray(12, q.indexOf(0, 12) + 5);
  const records = ips.map((ip) => Buffer.from([0xc0, 12, 0, 1, 0, 1, 0, 0, 0, 60, 0, 4, ...ip.split(".").map(Number)]));
  dnsServer.send(Buffer.concat([head, question, ...records]), from.port, from.address);
});
const servers = {};
let target;

const listen = (server, ...args) => new Promise((resolve) => (server.listen || server.bind).call(server, ...args, () => resolve(server.address().port)));
const post = (options) => fetchVia(`https://${HOST}/x?y=1`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}", ...options });
let fetchVia;

describe.skipIf(!tls.setDefaultCACertificates)("MITM DNS bypass", () => {
  beforeAll(async () => {
    const pems = { good: selfSigned(HOST), wrongName: selfSigned("other.example") };
    tls.setDefaultCACertificates([pems.good.cert, pems.wrongName.cert]);
    for (const [name, pem] of Object.entries(pems)) {
      const server = https.createServer(pem, (req, res) => { requests++; handler(req, res); });
      server.on("connection", () => { connections++; });
      servers[name] = { server, port: await listen(server, 0, "127.0.0.1") };
    }
    const dnsPort = await listen(dnsServer, 0, "127.0.0.1");
    dns.Resolver.prototype.setServers = function () { return real.setServers.call(this, [`127.0.0.1:${dnsPort}`]); };
    dns.promises.lookup = async () => ({ address: hosts, family: 4 });
    dns.lookup = (_host, options, callback) => {
      const family = net.isIP(hosts);
      return options.all ? callback(null, [{ address: hosts, family }]) : callback(null, hosts, family);
    };
    net.Socket.prototype.connect = function (...args) {
      if (args[0] === 443) args[0] = target.port;
      const options = Array.isArray(args[0]) ? args[0][0] : args[0];
      if (Number(options?.port) === 443) options.port = target.port;
      return real.connect.apply(this, args);
    };
  });

  afterAll(async () => {
    net.Socket.prototype.connect = real.connect;
    dns.Resolver.prototype.setServers = real.setServers;
    dns.lookup = real.lookup;
    dns.promises.lookup = real.lookupPromise;
    tls.setDefaultCACertificates(real.cas);
    dnsServer.close();
    for (const { server } of Object.values(servers)) { server.closeAllConnections(); server.close(); }
  });

  beforeEach(async () => {
    vi.resetModules();
    for (const name of ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"]) vi.stubEnv(name, "");
    vi.stubEnv("STRICT_SSL", "true");
    vi.spyOn(console, "warn").mockReset().mockImplementation(() => {});
    answer = ["127.0.0.1"];
    hosts = "::ffff:127.0.0.1"; // reaches the mock, but does not look like a MITM /etc/hosts entry
    target = servers.good;
    handler = (_req, res) => res.end("ok");
    fetchVia = (await import("../../open-sse/utils/proxyFetch.js")).proxyAwareFetch;
    for (const { server } of Object.values(servers)) server.closeAllConnections();
    queries = connections = requests = 0;
  });

  it("reuses one socket and one DNS answer for sequential requests", async () => {
    for (let i = 0; i < 20; i++) {
      const ctrl = new AbortController();
      expect(await (await post({ signal: ctrl.signal })).text()).toBe("ok");
      ctrl.abort(); // a late abort must not touch the pooled socket
    }
    expect({ requests, connections, queries }).toEqual({ requests: 20, connections: 1, queries: 1 });
  });

  it("sends the same request and returns the raw response: no redirect, no decompression", async () => {
    let seen;
    handler = (req, res) => {
      seen = { url: req.url, method: req.method, headers: req.headers, sni: req.socket.servername };
      res.writeHead(302, { location: "/elsewhere", "content-encoding": "gzip", "retry-after": "7" }).end("not gzip");
    };
    const res = await post();
    expect(seen).toEqual({
      url: "/x?y=1", method: "POST", sni: HOST,
      headers: { "content-type": "application/json", host: HOST, "transfer-encoding": "chunked", connection: "keep-alive" },
    });
    expect([res.status, res.ok, res.headers.get("retry-after"), await res.text()]).toEqual([302, false, "7", "not gzip"]);
    expect(requests).toBe(1);
  });

  it("rejects with the abort reason while the upstream withholds headers, and does not resend", async () => {
    const closed = new Promise((resolve) => { handler = (req) => req.socket.once("close", () => resolve("closed")); });
    const reason = new Error("header timeout");
    const ctrl = new AbortController();
    const pending = post({ signal: ctrl.signal }).catch((e) => e);
    await vi.waitFor(() => expect(requests).toBe(1));
    ctrl.abort(reason);
    expect(await Promise.race([pending, new Promise((r) => setTimeout(r, 2000, "still pending"))])).toBe(reason);
    expect(await closed).toBe("closed");
    expect(requests).toBe(1);
  });

  it("stops the upstream when the client aborts mid-stream", async () => {
    const closed = new Promise((resolve) => { handler = (_req, res) => { res.write("first"); res.once("close", () => resolve("closed")); }; });
    const ctrl = new AbortController();
    const reader = (await post({ signal: ctrl.signal })).body.getReader();
    expect(Buffer.from((await reader.read()).value).toString()).toBe("first");
    ctrl.abort();
    await expect(reader.read()).rejects.toMatchObject({ name: "AbortError" });
    expect(await Promise.race([closed, new Promise((r) => setTimeout(r, 2000, "still open"))])).toBe("closed");
  });

  it.each(["silent", "nxdomain"])("asks a %s Google DNS once, then uses system DNS", async (mode) => {
    answer = mode;
    expect(await (await post()).text()).toBe("ok");
    const first = queries;
    expect(first).toBeGreaterThan(0);
    for (let i = 0; i < 3; i++) expect(await (await post()).text()).toBe("ok");
    expect(queries).toBe(first);
  });

  it("keeps asking Google DNS after a failure while /etc/hosts points at the MITM server", async () => {
    hosts = "127.0.0.1";
    answer = "nxdomain";
    await (await post()).text();
    answer = ["127.0.0.1"];
    const before = queries;
    await (await post()).text();
    expect(queries).toBe(before + 1);
  });

  it("drops a dead address and uses the next one", async () => {
    answer = [DEAD_IP, "127.0.0.1"];
    hosts = DEAD_IP; // system DNS is no help either
    const ctrl = new AbortController();
    const first = post({ signal: ctrl.signal }).catch((e) => e);
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("MITM bypass failed")), 8000);
    ctrl.abort();
    await first;
    expect(await (await post()).text()).toBe("ok");
    expect(queries).toBe(1);
  }, 15000);

  it("refuses a certificate for another name", async () => {
    target = servers.wrongName;
    await expect(post()).rejects.toMatchObject({ cause: { code: "ERR_TLS_CERT_ALTNAME_INVALID" } });
    expect(requests).toBe(0);
  });
});
