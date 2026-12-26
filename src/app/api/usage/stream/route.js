import { getUsageStats, statsEmitter, getActiveRequests, getActiveProviders } from "@/lib/db/index.js";
import { parseUsageQuery } from "../usageQuery";
import { SSE_HEADERS } from "open-sse/utils/sseConstants.js";

export const dynamic = "force-dynamic";

// EventEmitter invokes every tab synchronously. Share just that turn's work,
// including serialization, without caching stale results across events.
let liveFrame;
function sharedLiveFrame() {
  if (!liveFrame) {
    liveFrame = getActiveRequests().then(live => `data: ${JSON.stringify(live)}\n\n`);
    queueMicrotask(() => { liveFrame = null; });
  }
  return liveFrame;
}

export async function GET(request) {
  // Opt-in compatibility snapshot: ?period=<period> adds one getUsageStats()
  // result to the first frame only. Later frames stay live-only.
  const totals = request?.url && new URL(request.url).searchParams.has("period") ? parseUsageQuery(request) : null;
  if (totals?.error) return Response.json({ error: totals.error }, { status: 400 });
  const signal = request?.signal;
  const encoder = new TextEncoder();
  const state = { closed: false, keepalive: null, onAbort: null, send: null, sendActivity: null, lastFrame: null, totals };
  const cleanup = () => {
    if (state.closed) return;
    state.closed = true;
    signal?.removeEventListener("abort", state.onAbort);
    if (state.send) {
      statsEmitter.off("update", state.send);
      statsEmitter.off("pending", state.send);
    }
    if (state.sendActivity) statsEmitter.off("activity", state.sendActivity);
    clearInterval(state.keepalive);
  };

  const stream = new ReadableStream({
    async start(controller) {
      // Next.js can signal a disconnect without calling the stream's cancel().
      state.onAbort = () => {
        if (state.closed) return;
        cleanup();
        controller.close();
      };
      if (signal?.aborted) return state.onAbort();
      signal?.addEventListener("abort", state.onAbort, { once: true });

      const fail = (error) => {
        if (state.closed) return;
        cleanup();
        controller.error(error);
      };
      // The small activity frame must not wait for batched usage totals.
      state.sendActivity = () => {
        if (state.closed) return;
        try {
          controller.enqueue(encoder.encode(`event: activity\ndata: ${JSON.stringify(getActiveProviders())}\n\n`));
        } catch (error) {
          fail(error);
        }
      };
      statsEmitter.on("activity", state.sendActivity);
      state.sendActivity();

      // Live fields only: period totals come from /api/usage/stats.
      state.send = async () => {
        if (state.closed) return;
        try {
          let frame;
          if (state.totals) {
            const { period, keyId } = state.totals;
            state.totals = null;
            const live = await getActiveRequests();
            const payload = { ...(await getUsageStats(period, keyId)), ...live };
            frame = `data: ${JSON.stringify(payload)}\n\n`;
          } else {
            frame = await sharedLiveFrame();
          }
          // One finished request fires both "pending" and "update".
          if (state.closed || frame === state.lastFrame) return;
          state.lastFrame = frame;
          controller.enqueue(encoder.encode(frame));
        } catch (error) {
          fail(error);
        }
      };

      await state.send();
      if (state.closed) return;

      statsEmitter.on("update", state.send);
      statsEmitter.on("pending", state.send);

      state.keepalive = setInterval(() => {
        if (state.closed) { clearInterval(state.keepalive); return; }
        try {
          controller.enqueue(encoder.encode(": ping\n\n"));
        } catch (error) {
          fail(error);
        }
      }, 25000);
    },

    cancel: cleanup,
  });

  return new Response(stream, { headers: { ...SSE_HEADERS } });
}
