// Next's `compress` gzips and sync-flushes every SSE write unless Cache-Control says no-transform.
import http from "node:http";
import { createRequire } from "node:module";
import { describe, it, expect } from "vitest";
import { SSE_HEADERS, SSE_HEADERS_NO_BUFFER, SSE_HEADERS_CORS } from "../../open-sse/utils/sseConstants.js";

// The exact middleware Next's server runs.
const compression = createRequire(import.meta.url)("next/dist/compiled/compression");

async function encodingFor(headers) {
  const mw = compression();
  const server = http.createServer((req, res) => mw(req, res, () => {
    res.writeHead(200, headers);
    res.write("data: " + "x".repeat(2000) + "\n\n");
    res.end();
  }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    return await new Promise((resolve, reject) => {
      http.get({ port: server.address().port, host: "127.0.0.1", headers: { "accept-encoding": "gzip" } }, (res) => {
        res.resume();
        res.on("end", () => resolve(res.headers["content-encoding"]));
      }).on("error", reject);
    });
  } finally {
    server.close();
  }
}

describe("SSE responses are not gzipped", () => {
  it.each([
    ["SSE_HEADERS", SSE_HEADERS],
    ["SSE_HEADERS_NO_BUFFER", SSE_HEADERS_NO_BUFFER],
    ["SSE_HEADERS_CORS", SSE_HEADERS_CORS],
  ])("%s", async (_, headers) => {
    expect(await encodingFor(headers)).toBeUndefined();
  });

  it("still gzips ordinary JSON", async () => {
    expect(await encodingFor({ "Content-Type": "application/json" })).toBe("gzip");
  });
});
