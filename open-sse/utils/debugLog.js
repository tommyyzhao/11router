// Debug logging utility — only active in dev mode (NODE_ENV !== "production")
// Outputs are tagged with [DBG:tag] for easy grep/filter
import { formatClockTime as ts } from "./clockTime.js";

const isDev = process.env.NODE_ENV !== "production";

export function dbg(tag, msg) {
  if (!isDev) return;
  console.debug(`[${ts()}] 🐛 [DBG:${tag}] ${msg}`);
}

export const isDebugEnabled = isDev;
