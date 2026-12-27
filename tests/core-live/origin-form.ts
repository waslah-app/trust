/**
 * Loopback test servers in `tests/core-live/` (the https tap in `identity-events.test.ts` and the
 * rewriting proxy in `real-core.test.ts`) forward what they receive to one fixed upstream.
 *
 * `new URL(req.url, base)` is not safe for that: when `req.url` is absolute-form
 * (`http://other/x`, which Node's HTTP server passes through unchanged) or scheme-relative
 * (`//other/x`, `/\other/x`), the base is ignored and the request leaves for another host
 * (CodeQL `js/request-forgery`, trust alerts #3 and #4). These helpers keep the upstream host and
 * port fixed and take only an origin-form path from the request; anything else is refused.
 */
import type { RequestOptions } from "node:http";

/** The request-target as an origin-form path ("/a?b"), or `null` when it could name another host. */
export function originFormPath(target: string | undefined): string | null {
  const path = target ?? "/";
  if (!path.startsWith("/") || path.startsWith("//") || /[\\\s]/.test(path)) return null;
  return path;
}

/** `http.request` options for `path` on the fixed `upstream` origin (host and port never come from the request). */
export function forwardOptions(upstream: string, path: string, init: Pick<RequestOptions, "method" | "headers">): RequestOptions {
  const base = new URL(upstream);
  if (base.protocol !== "http:") throw new Error(`forwardOptions: upstream must be http, got ${base.protocol}`);
  return { protocol: "http:", hostname: base.hostname, port: base.port, path, method: init.method, headers: init.headers };
}
