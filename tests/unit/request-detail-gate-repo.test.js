import { describe, it, expect, vi } from "vitest";

const settings = vi.hoisted(() => ({ enableObservability: false }));
vi.mock("@/lib/db/repos/settingsRepo.js", () => ({ getSettings: async () => settings }));
vi.mock("@/lib/db/driver.js", () => ({ getAdapter: async () => { throw new Error("no DB in this test"); } }));

await import("@/lib/db/repos/requestDetailsRepo.js");
const { isRequestDetailEnabled } = await import("../../open-sse/utils/requestDetailGate.js");

describe("requestDetailsRepo registers the request detail gate", () => {
  it("reports the observability setting", async () => {
    vi.stubEnv("ENABLE_REQUEST_LOGS", undefined);
    expect(await isRequestDetailEnabled()).toBe(false);
    vi.unstubAllEnvs();
  });
});
