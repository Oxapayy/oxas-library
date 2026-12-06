// The desktop app's network module, rebuilt for the TV app: requests go through Android
// (window.OxaNative.request), and every address passes the same rules as on the desktop.
import type { Source } from "../../desktop/src/model";
import { local, urlCheck, cleanHeaders } from "../../desktop/src/url-policy";
import { Buffer } from "./buffer";
export { local, urlCheck, cleanHeaders };

export type RequestOptions = {
  source?: Partial<Source>;
  media?: boolean;
  publicOnly?: boolean;
  method?: string;
  headers?: any;
  body?: string | Uint8Array;
  limit?: number;
  signal?: AbortSignal;
  raw?: boolean;
  budget?: { remaining: number };
};
export class ResponseLimitError extends Error {}

/** Android resolves host names and rejects private addresses itself (see NativeBridge). */
export function publicIP(_ip: string) {
  return true;
}

const pending = new Map<string, (result: any) => void>();
let counter = 0;
(window as any).__oxaNet = {
  done(id: string, result: any) {
    const resolve = pending.get(id);
    pending.delete(id);
    resolve?.(result);
  },
};

function native(url: string, options: any, signal?: AbortSignal): Promise<any> {
  return new Promise((resolve, reject) => {
    const aborted = () => reject(new DOMException("The request was cancelled.", "AbortError"));
    if (signal?.aborted) return aborted();
    const id = "r" + ++counter;
    const onAbort = () => { pending.delete(id); aborted(); };
    signal?.addEventListener("abort", onAbort, { once: true });
    pending.set(id, (result) => { signal?.removeEventListener("abort", onAbort); resolve(result); });
    (window as any).OxaNative.request(id, url, JSON.stringify(options));
  });
}

const redirects = new Set([301, 302, 303, 307, 308]);

export async function request(raw: string, opts: RequestOptions = {}, hops = 0): Promise<{
  stream: { resume(): void; destroy(): void };
  url: string;
  status: number;
  headers: Record<string, string>;
  data: Buffer;
}> {
  if (hops > 8) throw Error("Too many redirects.");
  const u = urlCheck(raw, opts.source, opts.media);
  const body = opts.body == null ? undefined : typeof opts.body === "string" ? opts.body : new TextDecoder().decode(opts.body);
  const r = await native(u.href, {
    method: opts.method || "GET",
    headers: cleanHeaders(opts.headers, true),
    ...(body === undefined ? {} : { body }),
    limit: opts.limit ?? 16 * 1024 * 1024,
    publicOnly: opts.publicOnly === true,
  }, opts.signal);
  if (r.error) {
    if (r.limit) throw new ResponseLimitError("The server response exceeds the size limit.");
    throw Error(r.error);
  }
  const status = Number(r.status), headers: Record<string, string> = r.headers || {};
  if (redirects.has(status) && headers.location) {
    const next = new URL(headers.location, u);
    if (u.protocol === "https:" && next.protocol === "http:" && !opts.media) throw Error("An insecure redirect was blocked.");
    return request(next.href, {
      ...opts,
      headers: next.origin === u.origin ? opts.headers : cleanHeaders(opts.headers, false),
      method: status === 303 ? "GET" : opts.method,
      body: status === 303 ? undefined : opts.body,
    }, hops + 1);
  }
  return { stream: { resume() {}, destroy() {} }, url: u.href, status, headers, data: Buffer.from(r.body || "", "base64") };
}

export async function bytes(raw: string, opts: RequestOptions = {}) {
  const r = await request(raw, opts);
  if (opts.budget) {
    opts.budget.remaining -= r.data.length;
    if (opts.budget.remaining < 0) throw new ResponseLimitError("The source exceeds the library response budget. Add a smaller library.");
  }
  if (!opts.raw && (r.status < 200 || r.status >= 300))
    throw Error(r.status === 401 || r.status === 403 ? "Source access was rejected. Check your login or subscription." : `Source request failed (${r.status}).`);
  return r;
}

export async function json(raw: string, opts: RequestOptions = {}) {
  const r = await bytes(raw, { ...opts, headers: { Accept: "application/json", ...opts.headers } });
  try {
    return JSON.parse(r.data.toString());
  } catch {
    throw Error("The source did not return a supported library response.");
  }
}

export const webStream = () => {
  throw Error("Streaming responses are not used in the TV app.");
};
