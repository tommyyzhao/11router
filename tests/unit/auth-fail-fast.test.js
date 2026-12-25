// 401/403 refresh: an impossible refresh must not back off; a possible one keeps its retries.
import { generateKeyPairSync } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const fetchMock = vi.hoisted(() => vi.fn());
vi.mock("../../open-sse/utils/proxyFetch.js", () => ({ proxyAwareFetch: fetchMock, default: fetchMock }));

import { getExecutor } from "../../open-sse/executors/index.js";
import { handleEmbeddingsCore } from "../../open-sse/handlers/embeddingsCore.js";
import { refreshWithRetry } from "../../open-sse/services/tokenRefresh.js";

const json = (body, status = 200) => new Response(JSON.stringify(body), { status });
// Mirrors the call in chatCore / embeddingsCore / imageGenerationCore.
const refresh = (ex, creds) =>
  refreshWithRetry(() => ex.refreshCredentials(creds), ex.canRefresh(creds) ? 3 : 1);

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

describe("canRefresh", () => {
  it.each(["openai", "openrouter", "azure", "bedrock", "claude", "iflow", "kilocode", "vertex", "trae", "qoder", "windsurf", "zed"])(
    "%s with only an API key is unrefreshable",
    (p) => expect(getExecutor(p).canRefresh({ apiKey: "k" })).toBe(false),
  );
  it.each(["claude", "kimi", "cline", "opencode-go"])(
    "%s with a refresh token is refreshable",
    (p) => expect(getExecutor(p).canRefresh({ refreshToken: "r" })).toBe(true),
  );
  // Fail safe: an executor with its own refresh keeps retries whatever credential it uses.
  it.each(["codex", "kiro", "cursor", "antigravity", "gemini-cli", "google-ai-plan", "grok-cli", "chatgpt", "github", "minimax-code"])(
    "%s overrides refreshCredentials, so keeps retries",
    (p) => expect(getExecutor(p).canRefresh({})).toBe(true),
  );
  it("vertex service account is refreshable", () => {
    const sa = JSON.stringify({ type: "service_account", client_email: "a@b", private_key: "p", project_id: "x" });
    expect(getExecutor("vertex").canRefresh({ apiKey: sa })).toBe(true);
  });
});

describe("handler", () => {
  it.each([401, 403])("API-key account returns %i after one upstream call and no backoff", async (status) => {
    fetchMock.mockImplementation(async () => json({ error: { message: "bad key" } }, status));
    const timers = vi.spyOn(globalThis, "setTimeout");
    const result = await handleEmbeddingsCore({
      body: { input: "x" },
      modelInfo: { provider: "openai", model: "text-embedding-3-small" },
      credentials: { apiKey: "k" },
    });
    expect(result.status).toBe(status);
    expect(result.error).toContain("bad key");
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(timers.mock.calls.filter(([, ms]) => ms === 1000 || ms === 2000)).toEqual([]);
    timers.mockRestore();
  });
});

describe("transient refresh failures still recover", () => {
  it("OAuth: thrown first attempt, second succeeds", async () => {
    fetchMock.mockRejectedValueOnce(new Error("ECONNRESET")).mockResolvedValueOnce(json({ access_token: "new", refresh_token: "r2" }));
    const out = await refresh(getExecutor("claude"), { refreshToken: "throw-rt" });
    expect(out.accessToken).toBe("new");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("GitHub without a refresh token: null first attempt, second succeeds", async () => {
    fetchMock.mockResolvedValueOnce(json({}, 500)).mockResolvedValueOnce(json({ token: "cop", expires_at: 1 }));
    const out = await refresh(getExecutor("github"), { accessToken: "gh" });
    expect(out.copilotToken).toBe("cop");
  });

  it("Vertex service account: null first attempt, second succeeds", async () => {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048, privateKeyEncoding: { type: "pkcs8", format: "pem" }, publicKeyEncoding: { type: "spki", format: "pem" } });
    const apiKey = JSON.stringify({ type: "service_account", client_email: "retry@test", private_key: privateKey, project_id: "x" });
    fetchMock.mockResolvedValueOnce(json({}, 500)).mockResolvedValueOnce(json({ access_token: "vtok", expires_in: 3600 }));
    const out = await refresh(getExecutor("vertex"), { apiKey });
    expect(out.accessToken).toBe("vtok");
  });

  it("a successful rotating refresh spends the refresh token once", async () => {
    fetchMock.mockResolvedValue(json({ access_token: "a", refresh_token: "rot-2" }));
    await refresh(getExecutor("claude"), { refreshToken: "rot-1" });
    expect(fetchMock.mock.calls.map(([, init]) => JSON.parse(init.body).refresh_token)).toEqual(["rot-1"]);
  });
});
