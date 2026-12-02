// MiniMax image generation adapter (POST /v1/image_generation)
// Supports both native MiniMax responses ({ data: { image_urls, image_base64 }, base_resp })
// and OpenAI-compatible responses ({ data: [{ url, b64_json }] }).
import { createImageRefusalError, nowSec } from "./_base.js";
import { PROVIDER_MEDIA } from "../../providers/index.js";

const DEFAULT_BASE_URL = "https://api.minimax.io/v1/image_generation";

const SIZE_TO_ASPECT_RATIO = {
  "1024x1024": "1:1",
  "1536x1024": "3:2",
  "1024x1536": "2:3",
  "1792x1024": "16:9",
  "1024x1792": "9:16",
  "1280x720": "16:9",
  "720x1280": "9:16",
};

const MODEL_ID_MAP = {
  "minimax-image-01": "image-01",
};

function resolveAspectRatio(size) {
  if (!size || size === "auto") return "1:1";
  if (/^\d+:\d+$/.test(size)) return size;
  return SIZE_TO_ASPECT_RATIO[size] || "1:1";
}

function getBaseUrl() {
  return PROVIDER_MEDIA.minimax?.imageConfig?.baseUrl || DEFAULT_BASE_URL;
}

export default {
  buildUrl: () => getBaseUrl(),

  buildHeaders: (creds) => {
    const headers = { "Content-Type": "application/json" };
    const key = creds?.apiKey || creds?.accessToken;
    if (key) headers["Authorization"] = `Bearer ${key}`;
    return headers;
  },

  buildBody: (model, body) => {
    const upstreamModel = MODEL_ID_MAP[model] || model;
    const n = Math.max(1, Math.min(9, Number(body.n) || 1));
    const responseFormat = body.response_format === "url" ? "url" : "base64";
    return {
      model: upstreamModel,
      prompt: body.prompt,
      aspect_ratio: body.aspect_ratio || resolveAspectRatio(body.size),
      n,
      response_format: responseFormat,
    };
  },

  normalize: (responseBody) => {
    const baseResp = responseBody?.base_resp;
    if (baseResp && typeof baseResp.status_code === "number" && baseResp.status_code !== 0) {
      const code = baseResp.status_code;
      const msg = baseResp.status_msg || `MiniMax error (${code})`;
      // 1026 / 1027 are MiniMax content-safety / sensitive-content codes
      if (code === 1026 || code === 1027 || /sensitive|safety|policy|inappropriate/i.test(msg)) {
        throw createImageRefusalError(msg, {
          status: 422,
          code: "content_policy_violation",
          refusalReason: msg,
        });
      }
      const err = new Error(`${msg} (${code})`);
      err.status = code === 2049 || code === 1004 ? 401 : code === 1008 ? 402 : code === 1002 ? 429 : 400;
      throw err;
    }

    // Already OpenAI-formatted
    if (Array.isArray(responseBody?.data)) {
      return {
        created: responseBody.created || nowSec(),
        data: responseBody.data,
      };
    }

    const data = [];
    const b64List = responseBody?.data?.image_base64;
    if (Array.isArray(b64List)) {
      for (const b64 of b64List) {
        if (typeof b64 === "string" && b64) data.push({ b64_json: b64 });
      }
    }
    const urlList = responseBody?.data?.image_urls;
    if (data.length === 0 && Array.isArray(urlList)) {
      for (const url of urlList) {
        if (typeof url === "string" && url) data.push({ url });
      }
    }

    return { created: nowSec(), data };
  },
};
