import { describe, expect, it } from "vitest";
import go from "../../open-sse/providers/registry/opencode-go.js";
import free from "../../open-sse/providers/registry/opencode.js";
import { getModelSupportedFormats, getModelTargetFormat } from "../../open-sse/config/providerModels.js";
import { resolveTransport } from "../../open-sse/services/provider.js";
import { OpenCodeGoExecutor } from "../../open-sse/executors/opencode-go.js";
import { getCapabilitiesForModel } from "../../open-sse/providers/capabilities.js";
import { getPricingForModel } from "../../open-sse/providers/pricing.js";
import { getAppPackageVersion } from "../../open-sse/config/appConstants.js";

// Live unauthenticated Go catalog, 2026-12-01 (GET /inference/go/v1/models).
// Discovery is not proof of inference entitlement, so this pins the curated
// chat models synced from the live upstream catalog.
const ROOT = "https://opencode.ai/inference/go";
const ADDED = ["minimax-m3", "iceman-contributor-free", "gemini-4-argon", "hy4", "longcat-2.5", "step-5", "hy4-flash", "beam-contributor", "qwen4-max"];
const REMOVED = ["glm-5.2", "glm-5.1", "kimi-k2.6", "mimo-v2.5", "mimo-v2.5-pro", "minimax-m2.7", "minimax-m2.5", "space-bunny", "qwen3.7-max", "qwen3.6-plus", "hy3-preview", "omen-alpha", "grok-4.6", "gemini-4-argon-contributor", "longcat-2.5-preview-free", "cat-jam-free", "longcat-2.0", "step-5-preview", "beam-free", "longcat-2.5-free", "hy4-flash-free"];

describe("OpenCode Go current catalog", () => {
  it("adds current IDs, removes stale suggestions without disabling passthrough", () => {
    const ids = go.models.map(m => m.id);
    for (const id of ADDED) expect(ids).toContain(id);
    for (const id of REMOVED) expect(ids).not.toContain(id);
    for (const id of ["glm-5.3", "kimi-k2.7-code", "minimax-m3.1-flash", "qwen3.8-flash", "grok-4.7", "muse-spark-1.2-contributor", "claude-haiku-5-5"]) expect(ids).toContain(id);
    expect(go.passthroughModels).toBe(true);
    expect(getModelSupportedFormats("opencode-go", "deepseek-v4.1-flash")).toEqual(["openai", "claude", "openai-responses"]);
    expect(getModelSupportedFormats("opencode-go", "longcat-2.5")).toEqual(["openai"]);
  });

  it("uses canonical discovery, subscription notice and usage URL", () => {
    expect(go.modelsFetcher.url).toBe(`${ROOT}/v1/models`);
    expect(go.display.notice.text).toContain("$10");
    expect(go.display.notice.text).toContain("$40");
    expect(go.transport.usage.url).toBe(`${ROOT}/v1/usage`);
  });

  it("sets documented default wires without dropping established alternatives", () => {
    for (const id of ["minimax-m3", "qwen3.8-max", "qwen3.8-flash", "qwen3.7-plus"]) {
      expect(getModelTargetFormat("opencode-go", id)).toBe("claude");
      expect(getModelSupportedFormats("opencode-go", id)).toEqual(["openai", "claude"]);
    }
    expect(getModelSupportedFormats("opencode-go", "deepseek-v4-pro")).toEqual(["openai", "claude", "openai-responses"]);
    expect(getModelTargetFormat("opencode-go", "gemini-4-argon(high)")).toBe("gemini");
    expect(getModelSupportedFormats("opencode-go", "gemini-4-argon")).toEqual(["gemini"]);
    expect(getModelSupportedFormats("opencode-go", "beam-contributor")).toEqual(["openai"]);
  });

  it("keeps Free curated candidates and discovery separate from Go", () => {
    for (const id of ["seaglass-alpha-free", "hy4-flash-free"]) expect(free.models.map(m => m.id)).toContain(id);
    expect(free.modelsFetcher.url).toBe("https://opencode.ai/inference/v1/models");
    expect(free.noAuth).toBe(true);
  });
});

describe("OpenCode Go native Gemini transport", () => {
  const executor = new OpenCodeGoExecutor();
  for (const stream of [false, true]) {
    it(`builds fixed-host model URL and protocol auth (stream=${stream})`, () => {
      const model = "gemini-4-argon";
      const credentials = {
        apiKey: "test-go-key",
        runtimeTransport: resolveTransport("opencode-go", "gemini"),
        rawHeaders: { authorization: "Bearer client-secret", "x-api-key": "client-secret", "anthropic-beta": "client-beta" },
      };
      const url = executor.buildUrl(model, stream, 0, credentials);
      expect(url).toBe(`${ROOT}/google/v1beta/models/${model}:${stream ? "streamGenerateContent?alt=sse" : "generateContent"}`);
      const headers = executor.buildHeaders(credentials, stream, url, model);
      expect(headers["User-Agent"]).toBe(`9router/${getAppPackageVersion()}`);
      expect(headers["x-goog-api-key"]).toBe("test-go-key");
      expect(JSON.stringify(headers)).not.toContain("client-secret");
      for (const key of ["Authorization", "authorization", "x-api-key", "anthropic-version", "anthropic-beta"]) expect(headers[key]).toBeUndefined();
      expect(url).not.toContain("test-go-key");
      expect(headers["x-opencode-session"]).toMatch(/^ses_/);
    });
  }

  it("does not accept a runtime host override for Gemini", () => {
    expect(executor.buildUrl("gemini-4-argon", false, 0, { runtimeTransport: { baseUrl: "https://attacker.invalid" } })).toBe(`${ROOT}/google/v1beta/models/gemini-4-argon:generateContent`);
  });

  it("encodes model path data rather than allowing injected URL suffixes", () => {
    const model = "gemini-4-argon-contributor/../../x?key=secret";
    const url = executor.buildUrl(model, true, 0, { runtimeTransport: resolveTransport("opencode-go", "gemini") });
    expect(url).toBe(`${ROOT}/google/v1beta/models/${encodeURIComponent(model)}:streamGenerateContent?alt=sse`);
  });
});

describe("OpenCode Go scoped metadata and flat estimates", () => {
  for (const [model, contextWindow, maxOutput] of [
    ["grok-4.7", 500000, 500000],
    ["kimi-k2.7-code", 262144, 262144],
    ["qwen3.8-flash", 1000000, 131072],
    ["gemini-4-argon", 1048576, 65536],
    ["longcat-2.5", 1000000, 262144],
    ["hy4-flash", 1048576, 65536],
    ["step-5", 1000000, 65536],
    ["beam-contributor", 1048576, 131072],
  ]) {
    it(`pins ${model} limits`, () => {
      expect(getCapabilitiesForModel("opencode-go", model)).toMatchObject({ contextWindow, maxOutput });
    });
  }

  it("preserves provider-specific Haiku adaptive and GLM Flash thinking", () => {
    expect(getCapabilitiesForModel("opencode-go", "claude-haiku-5-5").thinkingFormat).toBe("claude-adaptive");
    expect(getCapabilitiesForModel("opencode-go", "glm-5.3-flash").thinkingFormat).toBe("openai");
  });

  it("provides exact missing documented rates, free zero, leaves public Grok rate intact", () => {
    expect(getPricingForModel("opencode-go", "gemini-4-argon")).toMatchObject({ input: 2, output: 10, cached: 0.1 });
    expect(getPricingForModel("opencode-go", "step-5")).toMatchObject({ input: 1, output: 2.7, cached: 0.1 });
    expect(getPricingForModel("opencode-go", "longcat-2.5")).toMatchObject({ input: 0.3, output: 1.2, cached: 0.006 });
    expect(getPricingForModel("opencode-go", "hy4-flash")).toMatchObject({ input: 0.07, output: 0.281, cached: 0.003 });
    expect(getPricingForModel("opencode-go", "minimax-m3")).toMatchObject({ input: 0.3, output: 1.2, cached: 0.06 });
    for (const id of ["iceman-contributor-free", "beam-contributor"]) expect(getPricingForModel("opencode-go", id)).toMatchObject({ input: 0, output: 0 });
    for (const id of ["seaglass-alpha-free", "hy4-flash-free"]) expect(getPricingForModel("oc", id)).toMatchObject({ input: 0, output: 0 });
    expect(getPricingForModel("opencode-go", "grok-4.7")).toMatchObject({ input: 2, output: 6, cached: 0.5 });
  });
});
