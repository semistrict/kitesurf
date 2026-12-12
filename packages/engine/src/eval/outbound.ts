// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Applies page-origin, cookie, CORS, interception, and egress rules to page requests.

import { WorkerEntrypoint } from "cloudflare:workers";
import type { SessionOutbound, SessionOutboundRequest } from "@kitesurf/jsrpc-types/page-script";
import {
  CONNECTION_ID_HEADER,
  FRAME_ID_HEADER,
  getTracker,
  type NetworkEventTracker,
} from "../cdp/network-events-registry.ts";
import { getCookieJar } from "../cdp/cookie-jar-registry.ts";
import { siteKey } from "../public-suffix.ts";
import { traceSpan, type Tracer } from "../tracing.ts";
import { LocalTracer } from "../tracing-local.ts";
import {
  selectInterception,
  registerParked,
  awaitVerdict,
  errorReasonToNet,
} from "../cdp/fetch-interception.ts";
import { getOutboundFilters, shouldBlock } from "../cdp/outbound-filter-registry.ts";
import { isTextLikeMime, headersToRecord } from "../cdp/network-events.ts";
import { classifyRequest, getRequestBlocker, parseResourceType } from "../request-blocker.ts";
import {
  type CredentialsMode,
  corsCheck,
  corsPreflight,
  corsUnsafeRequestHeaderNames,
  filterCorsResponseHeaders,
  isCorsExemptUrl,
  isSafelistedMethod,
  needsPreflight,
  preflightCacheLookup,
  clearPreflightCacheEntries,
} from "./cors.ts";
import { wbaHeadersFor, type WbaEnv } from "./web-bot-auth.ts";
import { directExternalFetch, type ExternalOutbound } from "./external-outbound.ts";
import { looksLikeSvg, sniffImageDims } from "./image-dims.ts";
import { MAX_ENTRY_BYTES, putAuthorFont, putOpaqueImage } from "./resource-store.ts";
import { MAX_SHAPED_FONT_BYTES, shapeFontBytes } from "./font-shaping.ts";
import { engineIsolateId, isForeignIsolate } from "./isolate-id.ts";
import { readCapped, readCappedBudgeted, withDeadline } from "../read-capped.ts";
import {
  KITESURF_CORS_VERDICT_HEADER,
  KITESURF_NOSNIFF_HEADER,
} from "@kitesurf/script-gate/gateway-headers";
import { determineReferrer, parseReferrerPolicy } from "@kitesurf/script-gate/referrer-policy";
import { hasNosniff, mimeEssence } from "@kitesurf/script-gate/mime";
import { takesFetchMetadata } from "../fetch-metadata.ts";
import { isForbiddenRequestHeader } from "./forbidden-headers.ts";
import { privateNetworkRefusal } from "./private-network.ts";

const RESOURCE_KEY_HEADER = "x-kitesurf-resource-key";
const IMAGE_WIDTH_HEADER = "x-kitesurf-image-width";
const IMAGE_HEIGHT_HEADER = "x-kitesurf-image-height";
const FONT_KEY_HEADER = "x-kitesurf-font-key";

function stripKitesurfHeaders(headers: Record<string, string>): void {
  for (const name of Object.keys(headers)) {
    if (name.toLowerCase().startsWith("x-kitesurf-")) delete headers[name];
  }
}

function failTrackedRequest(
  tracker: ReturnType<typeof getTracker>,
  requestId: string | null,
  reason: string,
): void {
  if (requestId && tracker) tracker.failRequest(requestId, reason);
}

export interface OutboundProps {
  pageOrigin: string;
  // The SameSite site for cookies when it is not pageOrigin's, as for a frame's requests: the
  // top-level origin, or "" when an ancestor is cross-site with it.
  cookieSiteOrigin?: string;
  // The document that initiated the request, when it is not the request's own origin: an
  // embedder for a frame document, or the page for a navigation it started. Used only for the
  // Private Network Access check; pageOrigin still drives SOP/CORS.
  privateNetworkInitiator?: string;
  externalOutbound?: ExternalOutbound;
  // The host's egress transport; unlike externalOutbound, it keeps the engine's egress policy.
  egress?: ExternalOutbound;
  // Isolate-local registry key for `egress` when crossing structured-clone boundaries.
  egressKey?: string;
  engineIsolateId?: string;
  localTraceParent?: import("../tracing.ts").SpanContext;
  mainFrameId?: string;
  mainLoaderId?: string;
  extraHeaders?: Record<string, string>;
  pageUrl?: string;
  // The document response's Referrer-Policy, shared with frame navigation.
  referrerPolicy?: string;
  connectionId?: string;
  interceptConnectionId?: string;
  cookieKey?: string;
  allowDocumentBypass?: boolean;
  /** Set only by the top-level navigation stub; the user asked for this document. */
  skipRequestBlocker?: boolean;
  topLevelDocument?: boolean;
  walksOwnRedirects?: boolean;
  /** Sealed pixel-free mode substitutes shaping-only fonts. */
  pixelFree?: boolean;
  /** Set on the page isolate's channels: page script chose the request headers. */
  pageRealm?: boolean;
}

const ASSET_SENTINEL_HOST = "kitesurf-fonts";

const ASSET_CACHE_MAX_ENTRY_BYTES = 1_048_576;
const ASSET_CACHE_MAX_TOTAL_BYTES = 4_194_304;
const assetCache = new Map<string, Uint8Array>();
let assetCacheBytes = 0;
function assetCacheStore(path: string, bytes: Uint8Array): void {
  if (bytes.byteLength > ASSET_CACHE_MAX_ENTRY_BYTES) return;
  const prior = assetCache.get(path);
  if (prior) {
    assetCache.delete(path);
    assetCacheBytes -= prior.byteLength;
  }
  while (assetCacheBytes + bytes.byteLength > ASSET_CACHE_MAX_TOTAL_BYTES && assetCache.size > 0) {
    const oldest = assetCache.keys().next().value as string | undefined;
    if (oldest === undefined) break;
    const evicted = assetCache.get(oldest);
    assetCache.delete(oldest);
    assetCacheBytes -= evicted ? evicted.byteLength : 0;
  }
  if (bytes.byteLength > ASSET_CACHE_MAX_TOTAL_BYTES) return;
  assetCache.set(path, bytes);
  assetCacheBytes += bytes.byteLength;
}

export function assetCacheRetainedBytes(): number {
  return assetCacheBytes;
}

const EGRESS_HEADERS_TIMEOUT_MS = 10_000;
const DOCUMENT_HEADERS_TIMEOUT_MS = 25_000;

const PIXEL_BODY_DEADLINE_MS = 10_000;
const SLOW_EGRESS_HEADERS_THRESHOLD_MS = 2_000;
const MAX_SLOW_HEADER_URL_PREVIEW_CHARS = 160;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

const STATUS_CARRIER = 599;
export const CARRIED_STATUS_HEADER = "x-kitesurf-status";

const SUBRESOURCE_SPAN_BUDGET = 250;
const MAX_SUBRESOURCE_SPAN_CONNECTIONS = 256;
const subresourceSpanCounts = new Map<string, number>();

function takeSubresourceSpanBudget(connectionId: string | null): boolean {
  const key = connectionId ?? "unknown";
  const n = subresourceSpanCounts.get(key) ?? 0;
  if (n >= SUBRESOURCE_SPAN_BUDGET) return false;
  if (
    !subresourceSpanCounts.has(key) &&
    subresourceSpanCounts.size >= MAX_SUBRESOURCE_SPAN_CONNECTIONS
  ) {
    const oldest = subresourceSpanCounts.keys().next().value;
    if (oldest !== undefined) subresourceSpanCounts.delete(oldest);
  }
  subresourceSpanCounts.set(key, n + 1);
  return true;
}

const outboundInflight = new Map<string, number>();

export function getOutboundInflight(connectionId: string): number {
  return outboundInflight.get(connectionId) ?? 0;
}

const foreignIsolateNoted = new Set<string>();
const FOREIGN_ISOLATE_NOTED_CAP = 1024;

function noteForeignIsolate(connectionId: string): void {
  if (foreignIsolateNoted.has(connectionId)) return;
  if (foreignIsolateNoted.size >= FOREIGN_ISOLATE_NOTED_CAP) {
    foreignIsolateNoted.clear();
  }
  foreignIsolateNoted.add(connectionId);
  console.warn(
    `[ks-outbound] foreign isolate: session=${connectionId || "?"} fetch ran outside the owning engine isolate; engine-held state skipped`,
  );
}

export type SandboxOutboundEnv = WbaEnv & {
  FONT_ASSETS: { fetch(req: Request): Promise<Response> };
  HOST_TRACER?: Tracer;
  /** "1" lets page-chosen requests reach loopback and private addresses. */
  KITESURF_ALLOW_PRIVATE_NETWORK?: string;
};

export type SandboxOutboundExports = {
  SandboxOutbound(opts: { props: OutboundProps }): Fetcher;
};

/** Outbound props a caller supplies; the override seals in the connection's outbound hooks. */
export type CallerOutboundProps = Omit<OutboundProps, "externalOutbound" | "egress" | "egressKey">;

export interface SandboxOutboundOverride {
  readonly external: boolean;
  parent(props: CallerOutboundProps): Fetcher;
  loaded(props: CallerOutboundProps): Fetcher;
  session(props: CallerOutboundProps): SessionOutboundHandle;
  final(request: Request): Promise<Response>;
}

/** A page session's outbound callback and the bodies it is still streaming into that page. */
export interface SessionOutboundHandle {
  outbound: SessionOutbound;
  /** Ends every body this handle handed out and fails later requests; the page is retiring. */
  cancelBodies(reason?: string): void;
}

function sessionRequest(req: SessionOutboundRequest): Request {
  return new Request(req.url, {
    method: req.method,
    headers: req.headers,
    body: req.body,
    redirect: "manual",
  });
}

export function rpcSafeResponse(resp: Response): Response {
  if (resp.status >= 200 && resp.status <= 599) return resp;
  let body = resp.body;
  if (resp.status < 200) {
    void body?.cancel().catch(() => {});
    if (resp.status !== 101) throw new TypeError("Failed to fetch");
    body = null;
  }
  return corsFilteredResponse(resp, body, new Headers(resp.headers));
}

// Fetch §2.2.2 forbids page script from reading these; the runtime's own headers expose them.
function pageVisibleResponse(resp: Response): Response {
  if (!resp.headers.has("set-cookie") && !resp.headers.has("set-cookie2")) return resp;
  const headers = new Headers(resp.headers);
  headers.delete("set-cookie");
  headers.delete("set-cookie2");
  if (resp.status === 101) {
    return new Response(null, {
      status: 101,
      statusText: resp.statusText,
      webSocket: resp.webSocket,
      headers,
    });
  }
  return corsFilteredResponse(resp, resp.body, headers);
}

export type OutboundPolicyRefusal =
  | { readonly kind: "filter"; readonly reason: string }
  | { readonly kind: "blocker"; readonly reason: string; readonly matched: string };

/**
 * The connection's URL/resource filters and host blocklist for one URL, without egress, so a
 * cache can apply the same admission a real hop would. `pageHost` is "" for an opaque document.
 */
export function outboundPolicyRefusal(
  connectionId: string,
  url: string,
  resourceType: string,
  pageHost: string,
  skipRequestBlocker: boolean,
): OutboundPolicyRefusal | null {
  if (!connectionId) return null;
  const filters = getOutboundFilters(connectionId);
  if (filters) {
    const decision = shouldBlock(filters, url, resourceType);
    if (decision.blocked) return { kind: "filter", reason: decision.reason };
  }
  if (skipRequestBlocker) return null;
  const verdict = classifyRequest(
    getRequestBlocker(connectionId),
    url,
    pageHost,
    parseResourceType(resourceType),
  );
  return verdict ? { kind: "blocker", reason: verdict.reason, matched: verdict.matched } : null;
}

interface SessionBody {
  reader: ReadableStreamDefaultReader<Uint8Array>;
  controller: ReadableStreamDefaultController<Uint8Array>;
}

const SESSION_BODY_ABORT_MESSAGE = "The operation was aborted.";

// A body streaming into a retired page keeps that page's isolate alive, and the page may be
// killed before its own cancel arrives, so the engine ends the bodies it handed out when it
// retires the page, as a browser cancels a document's loads.
function createSessionOutboundHandle(send: SessionOutbound): SessionOutboundHandle {
  const liveBodies = new Set<SessionBody>();
  let retiredWith: DOMException | null = null;

  const abortError = (reason: string): DOMException => new DOMException(reason, "AbortError");

  const ownBody = (response: Response): Response => {
    const source = response.body;
    if (source === null) return response;
    const reader = source.getReader();
    let body: SessionBody | null = null;
    const forget = (): void => {
      if (body !== null) liveBodies.delete(body);
    };
    const wrapped = new ReadableStream<Uint8Array>({
      start(controller) {
        body = { reader, controller };
        liveBodies.add(body);
      },
      pull: (controller) => forwardChunks(reader, controller, forget),
      cancel(reason) {
        forget();
        return reader.cancel(reason);
      },
    });
    return new Response(wrapped, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };

  return {
    async outbound(request) {
      const response = await send(request);
      if (retiredWith !== null) {
        void response.body?.cancel(retiredWith).catch(() => {});
        throw new TypeError("Failed to fetch");
      }
      return ownBody(response);
    },
    cancelBodies(reason = SESSION_BODY_ABORT_MESSAGE) {
      const abort = abortError(reason);
      retiredWith = abort;
      for (const body of [...liveBodies]) {
        try {
          body.controller.error(abort);
        } catch {}
        void body.reader.cancel(abort).catch(() => {});
      }
      liveBodies.clear();
    },
  };
}

const MAX_REGISTERED_EGRESS = 256;
const registeredEgress = new Map<string, ExternalOutbound>();

function registerEgress(egress: ExternalOutbound): string {
  const key = crypto.randomUUID();
  if (registeredEgress.size >= MAX_REGISTERED_EGRESS) {
    const oldest = registeredEgress.keys().next().value;
    if (oldest !== undefined) registeredEgress.delete(oldest);
  }
  registeredEgress.set(key, egress);
  return key;
}

export function createSandboxOutboundOverride(
  exports: SandboxOutboundExports,
  env: SandboxOutboundEnv,
  externalOutbound?: ExternalOutbound,
  egress?: ExternalOutbound,
): SandboxOutboundOverride {
  const effectiveEgress = externalOutbound ? undefined : egress;
  const egressKey = effectiveEgress ? registerEgress(effectiveEgress) : undefined;
  const seal = (props: CallerOutboundProps): OutboundProps => ({
    ...props,
    externalOutbound,
    egress: effectiveEgress,
    egressKey,
    engineIsolateId: engineIsolateId(),
  });
  return {
    external: externalOutbound !== undefined,
    parent(props) {
      const sealed = seal(props);
      return {
        fetch: (request: Request) => SandboxOutbound.handle(env, sealed, request),
      } as Fetcher;
    },
    loaded(props) {
      // `exports.SandboxOutbound({ props })` structured-clones `props`; omit `egress` and
      // resolve via `egressKey` so host JS egress objects never throw DataCloneError.
      const { egress: _omitEgress, ...cloneable } = seal(props);
      return exports.SandboxOutbound({ props: { ...cloneable, pageRealm: true } });
    },
    session(props) {
      const sealed = { ...seal(props), pageRealm: true };
      return createSessionOutboundHandle(async (req) =>
        rpcSafeResponse(await SandboxOutbound.handle(env, sealed, sessionRequest(req))),
      );
    },
    final(request) {
      return directExternalFetch(externalOutbound ?? egress, request);
    },
  };
}

export class SandboxOutbound extends WorkerEntrypoint<SandboxOutboundEnv, OutboundProps> {
  override fetch(request: Request): Promise<Response> {
    return SandboxOutbound.handle(this.env, this.ctx.props, request);
  }

  static async handle(
    env: SandboxOutboundEnv,
    props: OutboundProps | undefined,
    request: Request,
  ): Promise<Response> {
    // Inflight accounting covers headers only (body streams past the
    // return) — matching the platform's awaiting-headers socket cap.
    const conn = props?.connectionId ?? request.headers.get(CONNECTION_ID_HEADER) ?? "";
    if (conn) {
      outboundInflight.set(conn, (outboundInflight.get(conn) ?? 0) + 1);
    }
    try {
      const response = await SandboxOutbound.fetchTraced(env, props, request);
      return props?.pageRealm === true ? pageVisibleResponse(response) : response;
    } finally {
      if (conn) {
        const n = (outboundInflight.get(conn) ?? 1) - 1;
        if (n <= 0) outboundInflight.delete(conn);
        else outboundInflight.set(conn, n);
      }
    }
  }

  private static async fetchTraced(
    env: SandboxOutboundEnv,
    props: OutboundProps | undefined,
    request: Request,
  ): Promise<Response> {
    const tracer = env.HOST_TRACER;
    if (!tracer) return SandboxOutbound.fetchPolicy(env, props, request);
    if (tracer.getSpanContext() === null) {
      const stamped = props?.localTraceParent;
      if (!(tracer instanceof LocalTracer) || !stamped) {
        return SandboxOutbound.fetchPolicy(env, props, request);
      }
      return tracer.runWithSpanContext(stamped, () =>
        SandboxOutbound.fetchSpanned(env, props, tracer, request),
      );
    }
    return SandboxOutbound.fetchSpanned(env, props, tracer, request);
  }

  private static async fetchSpanned(
    env: SandboxOutboundEnv,
    props: OutboundProps | undefined,
    tracer: import("../tracing.ts").Tracer,
    request: Request,
  ): Promise<Response> {
    const connectionId = props?.connectionId ?? request.headers.get(CONNECTION_ID_HEADER);
    if (!takeSubresourceSpanBudget(connectionId)) {
      return SandboxOutbound.fetchPolicy(env, props, request);
    }
    let host = "";
    let path = "";
    try {
      const u = new URL(request.url);
      host = u.hostname;
      path = u.pathname;
    } catch {}
    return traceSpan(
      tracer,
      "subresource.fetch",
      async (s) => {
        const resp = await SandboxOutbound.fetchPolicy(env, props, request);
        if (s && s.isRecording) {
          s.setTags({
            status: resp.status,
            contentLength: resp.headers.get("content-length") ?? "",
            blocked: resp.headers.get("x-kitesurf-blocked") ?? "",
          });
        }
        return resp;
      },
      {
        kind: request.headers.get("x-kitesurf-resource-type") ?? "Other",
        host,
        path,
      },
    );
  }

  private static async fetchAsset(env: SandboxOutboundEnv, parsedUrl: URL): Promise<Response> {
    const key = parsedUrl.pathname + parsedUrl.search;
    const hit = assetCache.get(key);
    if (hit) {
      return new Response(hit.slice(), {
        headers: { "content-type": "font/otf" },
      });
    }
    const cleanUrl = `https://kitesurf.invalid${key}`;
    const resp = await env.FONT_ASSETS.fetch(new Request(cleanUrl, { method: "GET" }));
    if (!resp.ok) return resp;
    const bytes = new Uint8Array(await resp.arrayBuffer());
    assetCacheStore(key, bytes);
    return new Response(bytes.slice(), {
      headers: { "content-type": "font/otf" },
    });
  }

  /**
   * Applies page-origin, cookie, CORS, interception, tracker, and egress rules to one request.
   * Policy blocks return responses; upstream fetch or interception failures can reject the call.
   */
  static async fetchPolicy(
    env: SandboxOutboundEnv,
    props: OutboundProps | undefined,
    request: Request,
  ): Promise<Response> {
    let parsedUrl: URL | null = null;
    try {
      parsedUrl = new URL(request.url);
    } catch {}
    if (parsedUrl && parsedUrl.hostname === ASSET_SENTINEL_HOST) {
      return SandboxOutbound.fetchAsset(env, parsedUrl);
    }

    const sealed = !!props;
    const pageRealm = sealed && props.pageRealm === true;
    const externalOutbound = props?.externalOutbound;
    const hostEgress = externalOutbound !== undefined;
    const resolvedEgress =
      props?.egress ?? (props?.egressKey ? registeredEgress.get(props.egressKey) : undefined);
    const transport = externalOutbound ?? resolvedEgress;
    const headerOrigin = request.headers.get("x-kitesurf-page-origin") ?? "";
    // "null" may narrow sealed identity to opaque; other header values cannot replace it.
    const pageOrigin =
      headerOrigin === "null" ? "" : sealed ? (props.pageOrigin ?? "") : headerOrigin;

    // SameSite keeps the sealed document origin even when CORS marks the request opaque.
    const cookieOriginSource = sealed
      ? (props.cookieSiteOrigin ?? props.pageOrigin ?? "")
      : headerOrigin === "null"
        ? ""
        : headerOrigin;
    const cookieContext = { initiatorOrigin: cookieOriginSource || null };

    const opaqueOrigin = !pageOrigin;

    const connectionId = sealed
      ? (props.connectionId ?? "")
      : (request.headers.get(CONNECTION_ID_HEADER) ?? "");
    const tracker = connectionId ? getTracker(connectionId) : undefined;
    const requestFrameId = sealed
      ? (props.mainFrameId ?? "")
      : (request.headers.get(FRAME_ID_HEADER) ?? "");
    const trackerAttribution = tracker?.attributionForTarget(requestFrameId);
    const networkFrameId = trackerAttribution?.frameId ?? requestFrameId;
    const networkLoaderId = trackerAttribution?.loaderId ?? props?.mainLoaderId ?? "";
    const networkSessionIds = trackerAttribution?.sessionIds ?? [];
    // Started once a hop is admitted; a block before that reports no network request.
    let requestId: string | null = null;

    // Chrome reports a blocked request as a DevTools Log entry. The page realm must never receive
    // the diagnostic, so it goes only to Log-enabled sessions of this request's own target.
    const logBlocked = (href: string, detail: string): void => {
      tracker?.logEntry(networkSessionIds, {
        source: "network",
        level: "error",
        text: detail.startsWith("kitesurf: ") ? detail.slice("kitesurf: ".length) : detail,
        timestamp: Date.now(),
        url: diagnosticUrl(href),
        lineNumber: 0,
        ...(requestId === null ? {} : { networkRequestId: requestId }),
      });
    };

    // CORS-family rejections keep their page-invisible generic body.
    const blockedForClient = (reason: string, href: string, detail: string): Response => {
      logBlocked(href, detail);
      return corsBlocked(reason, href, detail, pageRealm);
    };

    let target: URL;
    try {
      target = new URL(request.url);
    } catch {
      logBlocked(request.url, "kitesurf: invalid URL");
      return blocked("kitesurf: invalid URL", "invalid-url");
    }

    // Every redirect hop and WebSocket upgrade comes back through here. The document the
    // client asked to open is its own choice, so a navigation with no initiator is exempt;
    // a page-started navigation or a frame document names its initiator instead.
    const privateNetworkInitiator = props?.privateNetworkInitiator ?? pageOrigin;
    if (
      env.KITESURF_ALLOW_PRIVATE_NETWORK !== "1" &&
      (props?.skipRequestBlocker !== true || props?.privateNetworkInitiator !== undefined)
    ) {
      const refusal = privateNetworkRefusal(target, privateNetworkInitiator);
      if (refusal) {
        logBlocked(request.url, refusal);
        return blocked(refusal, "private-network");
      }
    }

    let allowed: URL;
    if (opaqueOrigin) {
      allowed = new URL("https://opaque.invalid/");
    } else {
      try {
        allowed = new URL(pageOrigin);
      } catch {
        logBlocked(request.url, "kitesurf: invalid page origin");
        return blocked("kitesurf: invalid page origin", "invalid-page-origin");
      }
    }

    if (allowed.host === "kitesurf.local") {
      const detail = "kitesurf: synthetic-origin fetch dropped (no network during bench)";
      logBlocked(request.url, detail);
      return blocked(detail, "synthetic-origin");
    }

    const targetOriginKey = originKey(target);
    const allowedOriginKey = originKey(allowed);
    const sameOrigin = !opaqueOrigin && targetOriginKey === allowedOriginKey;
    let crossOriginNow = !sameOrigin;

    const allowCrossOrigin = request.headers.get("x-kitesurf-allow-cross-origin") === "1";
    // The page's WebSocket opens through fetch() and can label its request with any type.
    const webSocketUpgrade = (request.headers.get("Upgrade") ?? "").toLowerCase() === "websocket";
    const resourceType = webSocketUpgrade
      ? "WebSocket"
      : (request.headers.get("x-kitesurf-resource-type") ?? "");
    const scriptCorsMode = request.headers.get("x-kitesurf-script-cors") ?? "";
    // A parser load is a read; a page can label any method with a parser resource type.
    const parserRead = request.method === "GET" || request.method === "HEAD";
    const safeCrossOriginType =
      (parserRead &&
        (resourceType === "Image" ||
          resourceType === "Stylesheet" ||
          (resourceType === "Script" && scriptCorsMode === "no-cors"))) ||
      (resourceType === "Document" && props?.allowDocumentBypass === true);
    const opaqueResourceBypass = allowCrossOrigin && safeCrossOriginType;

    const stylesheetCorsMode =
      resourceType === "Stylesheet"
        ? (request.headers.get("x-kitesurf-stylesheet-cors") ?? "")
        : "";
    const sheetWantsCors = stylesheetCorsMode === "cors" && !sameOrigin && !isCorsExemptUrl(target);

    const noCorsMode = request.headers.get("x-kitesurf-mode") === "no-cors";
    let opaqueNoCors = noCorsMode && !sameOrigin;
    // The redirect walkers (redirect-walk.ts, the fetch shim) refuse a non-HTTP(S) Location, as
    // Fetch does, so a CORS request cannot reach this data: exemption through a redirect.
    let needsCorsCheck =
      !sameOrigin && !opaqueResourceBypass && !noCorsMode && !isCorsExemptUrl(target);

    const corpApplies = noCorsMode || (resourceType === "Script" && scriptCorsMode === "no-cors");

    const credentialsHeader = request.headers.get("x-kitesurf-credentials");
    const credentialsMode: CredentialsMode | null =
      credentialsHeader === null
        ? null
        : credentialsHeader === "omit" ||
            credentialsHeader === "same-origin" ||
            credentialsHeader === "include"
          ? credentialsHeader
          : "same-origin";
    let credentialsInclude = sameOrigin
      ? credentialsMode !== "omit"
      : credentialsMode === "include";
    let sendCredentials = credentialsMode === null || credentialsInclude;
    if (pageRealm && credentialsMode === null) {
      // A page-realm sender that names no mode gets fetch's default ("same-origin"), so only a
      // same-origin hop carries jar cookies. The engine realm's own egress sends them either way.
      credentialsInclude = sameOrigin;
      sendCredentials = sameOrigin;
    }

    // Classify author headers before buildForwardRequest adds browser-owned headers.
    let authorUnsafeHeaders = needsCorsCheck ? corsUnsafeRequestHeaderNames(request.headers) : [];
    let wantsPreflight = needsCorsCheck && needsPreflight(request.method, request.headers);

    const foreignIsolate = isForeignIsolate(props?.engineIsolateId);
    if (foreignIsolate) noteForeignIsolate(connectionId);

    const pageHost = allowed.host === "opaque.invalid" ? "" : allowed.hostname;
    const refusal = outboundPolicyRefusal(
      connectionId,
      request.url,
      resourceType,
      pageHost,
      props?.skipRequestBlocker === true,
    );
    if (refusal?.kind === "filter") {
      return new Response(`kitesurf: outbound blocked — ${refusal.reason}\n`, {
        status: 451,
        statusText: "Blocked by kitesurf outbound filter",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-kitesurf-blocked-reason": refusal.reason,
        },
      });
    }
    if (refusal) {
      if (tracker) {
        const headers = headersToRecord(request.headers);
        stripKitesurfHeaders(headers);
        const requestId = tracker.beginRequest({
          url: request.url,
          method: request.method,
          headers,
          type: parseResourceType(resourceType),
          initiator: {
            type: request.headers.get("x-kitesurf-initiator") === "parser" ? "parser" : "script",
            url: pageOrigin,
          },
          loaderId: networkLoaderId,
          frameId: networkFrameId,
          sessionIds: networkSessionIds,
        });
        tracker.failRequest(requestId, "net::ERR_BLOCKED_BY_CLIENT", "subresource-filter");
      }
      return new Response(`kitesurf: outbound blocked — ${refusal.reason}\n`, {
        status: 451,
        statusText: "Blocked by kitesurf request blocker",
        headers: {
          "content-type": "text/plain; charset=utf-8",
          "x-kitesurf-blocked-reason": refusal.reason,
          "x-kitesurf-blocked-match": refusal.matched,
        },
      });
    }

    if (webSocketUpgrade) {
      const wsHeaders = new Headers();
      wsHeaders.set("Upgrade", "websocket");
      const proto = request.headers.get("Sec-WebSocket-Protocol");
      if (proto) wsHeaders.set("Sec-WebSocket-Protocol", proto);
      // A handshake does not follow redirects, so the page's opaque-origin header has no use here.
      // A browser always sends Origin, "null" for an opaque document, and its User-Agent.
      const wsOrigin = sealed ? props.pageOrigin : pageOrigin;
      wsHeaders.set("Origin", wsOrigin || "null");
      wsHeaders.set("User-Agent", request.headers.get("user-agent") || BROWSER_UA);
      const wsCookieKey = sealed
        ? props.cookieKey || connectionId
        : request.headers.get("x-kitesurf-cookie-key") || connectionId;
      const wsJar = wsCookieKey ? getCookieJar(wsCookieKey) : undefined;
      if (wsJar) {
        const cookieHeader = wsJar.cookieHeaderForUrl(request.url, cookieContext);
        if (cookieHeader) wsHeaders.set("cookie", cookieHeader);
      }
      const response = await directExternalFetch(
        transport,
        new Request(request.url, {
          method: "GET",
          headers: wsHeaders,
          redirect: "manual",
          signal: request.signal,
        }),
      );
      if (response.status === 101 && response.webSocket) return response;
      await response.body?.cancel().catch(() => {});
      throw new TypeError("WebSocket handshake failed");
    }

    const extraHeaders = props?.extraHeaders ?? {};
    const wbaHeaders = hostEgress ? {} : await wbaHeadersFor(env, target.host);
    let authorRequest = request;
    if (noCorsMode) {
      if (!isSafelistedMethod(request.method)) {
        const detail = `kitesurf: mode 'no-cors' only permits GET, HEAD and POST, not ${request.method}`;
        logBlocked(request.url, detail);
        return blocked(detail, "no-cors-method");
      }
      const unsafe = corsUnsafeRequestHeaderNames(request.headers);
      if (unsafe.length > 0) {
        const reduced = new Headers(request.headers);
        for (const name of unsafe) reduced.delete(name);
        authorRequest = new Request(request, { headers: reduced });
      }
    }
    let forwardRequest = buildForwardRequest({
      original: authorRequest,
      resourceType,
      pageOrigin,
      extraHeaders,
      pageUrl: props?.pageUrl,
      referrerPolicy: props?.referrerPolicy,
      wbaHeaders,
      corsMode: needsCorsCheck || sheetWantsCors,
      pageRealm,
      suppressOpaqueDefaultOrigin:
        resourceType === "Document" && props?.topLevelDocument === true && request.method === "GET",
    });

    // Sealed props or x-kitesurf-cookie-key select the jar; only a missing context key
    // falls back to connectionId, the default-context jar.
    const cookieKey =
      (sealed ? (props.cookieKey ?? "") : (request.headers.get("x-kitesurf-cookie-key") ?? "")) ||
      connectionId;
    const jar = cookieKey ? getCookieJar(cookieKey) : undefined;
    if (
      jar &&
      sendCredentials &&
      !forwardRequest.headers.has("cookie") &&
      props?.topLevelDocument !== true
    ) {
      const cookieHeader = jar.cookieHeaderForUrl(request.url, cookieContext);
      if (cookieHeader) {
        forwardRequest.headers.set("cookie", cookieHeader);
      }
    }

    if (tracker) {
      const typeHint = (request.headers.get("x-kitesurf-resource-type") ?? "Other") as
        | "Document"
        | "Stylesheet"
        | "Image"
        | "Script"
        | "XHR"
        | "Fetch"
        | "Other";
      const initType =
        request.headers.get("x-kitesurf-initiator") === "parser" ? "parser" : "script";
      requestId = tracker.beginRequest({
        url: request.url,
        method: request.method,
        headers: headersToRecord(forwardRequest.headers),
        type: typeHint,
        initiator: { type: initType, url: pageOrigin },
        loaderId: networkLoaderId,
        frameId: networkFrameId,
        sessionIds: networkSessionIds,
      });
    }

    const interceptConn = sealed
      ? props.interceptConnectionId || connectionId
      : (request.headers.get("x-kitesurf-intercept-connection") ?? connectionId);
    // The sealed frame id names the request's target, so only that target's sessions (or the
    // connection's root session) can pause it.
    const interception = interceptConn
      ? selectInterception(interceptConn, requestFrameId, forwardRequest.url, resourceType)
      : undefined;
    if (interception) {
      // Only the engine's own document walk carries an id header; a page's request is named by
      // the Network request the tracker just started.
      const networkId =
        requestId ??
        (sealed && props.pageRealm !== true && props.interceptConnectionId
          ? (request.headers.get("x-kitesurf-network-id") ?? "")
          : "");
      let postData: string | undefined;
      if (forwardRequest.method !== "GET" && forwardRequest.method !== "HEAD") {
        postData = await readBodyCapped(forwardRequest, POST_DATA_CAP_BYTES);
      }
      const parked = registerParked(interception, {
        url: forwardRequest.url,
        method: forwardRequest.method,
        headers: headersToRecord(forwardRequest.headers),
        postData,
        resourceType,
        frameId: networkFrameId,
        networkId,
      });
      const action = await awaitVerdict(interception, parked);
      if (action.kind === "fail") {
        const msg = errorReasonToNet(action.errorReason);
        if (requestId && tracker) tracker.failRequest(requestId, msg);
        throw new Error(msg);
      }
      if (action.kind === "fulfill") {
        const fulfillHeaders = new Headers();
        for (const h of action.responseHeaders ?? []) {
          fulfillHeaders.append(h.name, h.value);
        }
        const bodyBytes = action.body
          ? Uint8Array.from(atob(action.body), (c) => c.charCodeAt(0))
          : new Uint8Array(0);
        if (requestId && tracker) {
          tracker.completeRequest(requestId, {
            url: forwardRequest.url,
            status: action.responseCode,
            statusText: action.responsePhrase ?? "",
            headers: headersToRecord(fulfillHeaders),
            mimeType:
              (fulfillHeaders.get("content-type")?.split(";")[0] ?? "").trim() || "text/plain",
            bodyLength: bodyBytes.length,
            body: action.body ?? "",
            bodyBase64Encoded: true,
          });
        }
        const noBody = [101, 204, 205, 304].includes(action.responseCode);
        const fulfilled = new Response(noBody ? null : bodyBytes, {
          status: action.responseCode,
          statusText: action.responsePhrase ?? "",
          headers: fulfillHeaders,
        });
        if (needsCorsCheck && fulfilled.headers.has("access-control-allow-origin")) {
          const corsFailure = checkCorsResponse(fulfilled, pageOrigin, target, credentialsInclude);
          if (corsFailure) {
            failTrackedRequest(tracker, requestId, corsFailure.reason);
            return blockedForClient(corsFailure.reason, forwardRequest.url, corsFailure.message);
          }
        }
        return fulfilled;
      }
      if (
        action.url !== undefined ||
        action.method !== undefined ||
        action.headers !== undefined ||
        action.postData !== undefined
      ) {
        const oh = action.headers
          ? (() => {
              const h = new Headers();
              for (const e of action.headers) h.append(e.name, e.value);
              h.set(
                "accept-encoding",
                decodableAcceptEncoding(h.get("accept-encoding"), h.has("range")),
              );
              return h;
            })()
          : forwardRequest.headers;
        forwardRequest = new Request(action.url ?? forwardRequest.url, {
          method: action.method ?? forwardRequest.method,
          headers: oh,
          body:
            action.postData !== undefined
              ? Uint8Array.from(atob(action.postData), (c) => c.charCodeAt(0))
              : forwardRequest.body,
          redirect: "manual",
          signal: forwardRequest.signal,
        });
        if (action.url !== undefined && action.url !== target.href) {
          try {
            target = new URL(forwardRequest.url);
          } catch {}
          forwardRequest.headers.delete("cookie");
          const overrideCookie = jar?.cookieHeaderForUrl(forwardRequest.url, cookieContext);
          if (overrideCookie) {
            forwardRequest.headers.set("cookie", overrideCookie);
          }
          const stillSameOrigin = !opaqueOrigin && originKey(target) === allowedOriginKey;
          crossOriginNow = !stillSameOrigin;
          opaqueNoCors = noCorsMode && !stillSameOrigin;
          needsCorsCheck =
            !stillSameOrigin && !opaqueResourceBypass && !noCorsMode && !isCorsExemptUrl(target);
          credentialsInclude = stillSameOrigin
            ? credentialsMode !== "omit"
            : credentialsMode === "include";
          sendCredentials = credentialsMode === null || credentialsInclude;
          if (pageRealm && credentialsMode === null) {
            // Same default as the first hop: the page realm's uncarried mode is "same-origin".
            credentialsInclude = stillSameOrigin;
            sendCredentials = stillSameOrigin;
          }
          if (!sendCredentials) forwardRequest.headers.delete("cookie");
        }
        // Recompute from author headers, not browser headers added to forwardRequest.
        const authorHeaders = action.headers ? oh : request.headers;
        authorUnsafeHeaders = needsCorsCheck ? corsUnsafeRequestHeaderNames(authorHeaders) : [];
        wantsPreflight = needsCorsCheck && needsPreflight(forwardRequest.method, authorHeaders);
        const wbaAfter = hostEgress ? {} : await wbaHeadersFor(env, target.host);
        for (const [k, v] of Object.entries(wbaAfter)) {
          forwardRequest.headers.set(k, v);
        }
        if (needsCorsCheck) {
          forwardRequest.headers.set("origin", pageOrigin || "null");
        } else if (isCorsExemptUrl(target)) {
          // The first hop's Origin was for the URL the override replaced.
          forwardRequest.headers.delete("origin");
        }
      }
    }

    // Main fetch clears the URL's preflight grants when a request that needed one fails.
    const clearPreflightGrants = (): void => {
      if (!wantsPreflight || hostEgress || cookieKey === "") return;
      clearPreflightCacheEntries(cookieKey, pageOrigin || "null", forwardRequest.url);
    };

    if (wantsPreflight) {
      // Grants from a host egress hook are session-scoped (that hook answered them), so
      // they never enter the shared cache, and a host-egress session never trusts one from it.
      const cached =
        !hostEgress &&
        cookieKey !== "" &&
        preflightCacheLookup(
          cookieKey,
          pageOrigin || "null",
          forwardRequest.url,
          forwardRequest.method,
          authorUnsafeHeaders,
          credentialsInclude,
        );
      if (!cached) {
        const pfTimeout = new AbortController();
        const pfTimer = setTimeout(
          () => pfTimeout.abort(new Error("kitesurf: preflight headers timeout")),
          EGRESS_HEADERS_TIMEOUT_MS,
        );
        const pfSignal =
          typeof AbortSignal.any === "function" && forwardRequest.signal
            ? AbortSignal.any([forwardRequest.signal, pfTimeout.signal])
            : pfTimeout.signal;
        let verdict;
        try {
          verdict = await corsPreflight(
            {
              partition: cookieKey,
              url: forwardRequest.url,
              method: forwardRequest.method,
              unsafeNames: authorUnsafeHeaders,
              requestOrigin: pageOrigin || "null",
              credentialsInclude,
              userAgent: forwardRequest.headers.get("user-agent") ?? BROWSER_UA,
              referer: forwardRequest.headers.get("referer"),
              signal: pfSignal,
              cacheable: !hostEgress,
            },
            async (req) => {
              const pfWba = hostEgress ? {} : await wbaHeadersFor(env, target.host);
              for (const [k, v] of Object.entries(pfWba)) {
                req.headers.set(k, v);
              }
              return directExternalFetch(transport, req);
            },
          );
        } finally {
          clearTimeout(pfTimer);
        }
        if (verdict.reason) {
          clearPreflightGrants();
          if (requestId && tracker) tracker.failRequest(requestId, verdict.reason);
          return blockedForClient(
            verdict.reason,
            target.href,
            `kitesurf: Access to fetch at '${diagnosticUrl(target.href)}' from origin '${pageOrigin || "null"}' has been blocked by CORS policy: ` +
              `Response to preflight request doesn't pass access control check` +
              (verdict.message ? ` (${verdict.message})` : "."),
          );
        }
      }
    }

    let resp: Response;
    const __egressT0 = Date.now();
    const egressAbortCtl = new AbortController();
    // Top-level documents get more time before PageScript exists; live-page egress keeps 10 s.
    const headersCapMs =
      resourceType === "Document" && props?.topLevelDocument === true
        ? DOCUMENT_HEADERS_TIMEOUT_MS
        : EGRESS_HEADERS_TIMEOUT_MS;
    const egressAbortTimer = setTimeout(() => {
      egressAbortCtl.abort(new Error(`kitesurf: egress headers timeout after ${headersCapMs}ms`));
    }, headersCapMs);
    const egressSignal =
      typeof AbortSignal.any === "function" && forwardRequest.signal
        ? AbortSignal.any([forwardRequest.signal, egressAbortCtl.signal])
        : egressAbortCtl.signal;
    try {
      resp = await directExternalFetch(
        transport,
        new Request(forwardRequest, { signal: egressSignal }),
      );
      clearTimeout(egressAbortTimer);
      const __egressMs = Date.now() - __egressT0;
      if (__egressMs > SLOW_EGRESS_HEADERS_THRESHOLD_MS) {
        console.warn(
          `[ks-egress] slow headers: ${__egressMs}ms ` +
            `type=${request.headers.get("x-kitesurf-resource-type") ?? "Other"} ` +
            `url=${forwardRequest.url.slice(0, MAX_SLOW_HEADER_URL_PREVIEW_CHARS)}`,
        );
      }
    } catch (err) {
      clearTimeout(egressAbortTimer);
      clearPreflightGrants();
      if (requestId && tracker) {
        tracker.failRequest(requestId, err instanceof Error ? err.message : String(err));
      }
      if (egressAbortCtl.signal.aborted) {
        const detail = `kitesurf: egress timeout after ${headersCapMs}ms`;
        logBlocked(request.url, detail);
        return blocked(detail, "egress-timeout");
      }
      throw err;
    }

    if (jar && sendCredentials) {
      try {
        const setCookies =
          typeof resp.headers.getSetCookie === "function" ? resp.headers.getSetCookie() : [];
        for (const sc of setCookies) {
          if (typeof sc === "string" && sc.length > 0) {
            jar.setFromHeader(forwardRequest.url, sc, {
              ...cookieContext,
              topLevel: props?.topLevelDocument === true,
            });
          }
        }
      } catch {}
    }

    if (corpApplies) {
      const corp = (resp.headers.get("cross-origin-resource-policy") ?? "").trim();
      if (corp === "same-origin" || corp === "same-site") {
        // CORP names the document's own origin. A tainted redirect hop's "null" origin header
        // only makes the Origin header opaque; it must not move the resource-policy origin.
        const corpPageOrigin = sealed
          ? props.pageOrigin === "null"
            ? ""
            : (props.pageOrigin ?? "")
          : pageOrigin;
        let corpBlocked = true;
        try {
          const corpTarget = new URL(forwardRequest.url);
          const pageU = new URL(corpPageOrigin);
          if (originKey(corpTarget) === originKey(pageU)) {
            corpBlocked = false;
          } else {
            corpBlocked =
              corp === "same-origin" ||
              corpTarget.protocol !== pageU.protocol ||
              siteKey(corpTarget.hostname) !== siteKey(pageU.hostname);
          }
        } catch {}
        if (corpBlocked) {
          clearPreflightGrants();
          if (requestId && tracker) {
            tracker.failRequest(requestId, "corp-blocked");
          }
          return blockedForClient(
            "corp-blocked",
            forwardRequest.url,
            `kitesurf: Access to fetch at '${diagnosticUrl(forwardRequest.url)}' from origin '${pageOrigin || "null"}' has been blocked by Cross-Origin-Resource-Policy: ${corp}.`,
          );
        }
      }
    }

    if (needsCorsCheck) {
      const corsFailure = checkCorsResponse(resp, pageOrigin, target, credentialsInclude);
      if (corsFailure) {
        clearPreflightGrants();
        if (requestId && tracker) {
          tracker.failRequest(requestId, corsFailure.reason);
        }
        return blockedForClient(corsFailure.reason, target.href, corsFailure.message);
      }
    }

    const isRedirect =
      REDIRECT_STATUSES.has(resp.status) && (resp.headers.get("location") ?? "") !== "";
    const emptyLocationRedirect =
      REDIRECT_STATUSES.has(resp.status) && resp.headers.get("location") === "";
    const sheetMime =
      resourceType === "Stylesheet" ? mimeEssence(resp.headers.get("content-type")) : "";
    if (
      resourceType === "Stylesheet" &&
      // An error page is still a response: only a 2xx body that would apply as CSS is refused
      // for its type, so a 404 keeps its status instead of becoming a network failure.
      resp.ok &&
      !isRedirect &&
      !emptyLocationRedirect &&
      sheetMime !== "text/css" &&
      (hasNosniff(resp.headers.get("x-content-type-options")) ||
        // Like Chromium, a cross-origin sheet without a usable type still applies as CSS.
        (crossOriginNow && sheetMime !== "" && sheetMime !== "application/x-unknown-content-type"))
    ) {
      try {
        await resp.body?.cancel();
      } catch {}
      failTrackedRequest(tracker, requestId, "stylesheet-mime");
      const detail = "kitesurf: stylesheet response has an invalid MIME type";
      logBlocked(request.url, detail);
      return blocked(detail, "stylesheet-mime");
    }
    if (needsCorsCheck && isRedirect) {
      const location = resp.headers.get("location");
      if (location) {
        let hasUserinfo = false;
        try {
          const next = new URL(location, forwardRequest.url);
          hasUserinfo = next.username !== "" || next.password !== "";
        } catch {}
        if (hasUserinfo) {
          clearPreflightGrants();
          if (requestId && tracker) {
            tracker.failRequest(requestId, "cors-redirect-userinfo");
          }
          return blockedForClient(
            "cors-redirect-userinfo",
            forwardRequest.url,
            `kitesurf: Redirect from '${diagnosticUrl(forwardRequest.url)}' to a URL containing credentials is not allowed for a CORS request.`,
          );
        }
      }
    }
    const reduceToOpaque = opaqueNoCors && !isRedirect;

    const shellRedirect = isRedirect && crossOriginNow && props?.walksOwnRedirects !== true;

    const withholdImage =
      resourceType === "Image" && !isRedirect && crossOriginNow && opaqueResourceBypass;

    const interceptFont = resourceType === "Font" && !isRedirect && resp.ok && resp.body !== null;
    const shapeFont = interceptFont && props?.pixelFree === true;

    const shapedFont = async (out: Response, buffered: ArrayBuffer | null): Promise<Response> => {
      const rebuild = (body: BodyInit | null, headers: Headers): Response =>
        new Response(body, {
          status: out.status,
          statusText: out.statusText,
          headers,
        });
      let body: ArrayBuffer | Uint8Array | null = buffered;
      if (body === null) {
        // Preserve the untransformed fallback: a capped or budgeted read replays what it read.
        const capped = await readCappedBudgeted(out.body, MAX_SHAPED_FONT_BYTES, connectionId);
        if (!capped.bytes) {
          return rebuild(capped.rest, exposeHeaders(out.headers));
        }
        body = capped.bytes;
      }
      const bytes = body instanceof Uint8Array ? body : new Uint8Array(body);
      const headers = new Headers(exposeHeaders(out.headers));
      // A loopback call may reach a replacement isolate with a separate resource store.
      // Its font keys cannot be resolved by the creating isolate's renderer, so only
      // publish a key when this is the creating isolate.
      if (!shapeFont && !foreignIsolate) {
        const key = putAuthorFont(bytes, connectionId, props?.mainFrameId ?? "");
        if (key !== null) headers.set(FONT_KEY_HEADER, key.toString());
      }
      if (!shapeFont) return rebuild(bytes, headers);
      let shaped: Uint8Array | null = null;
      try {
        shaped = await shapeFontBytes(bytes, env.HOST_TRACER);
      } catch {
        shaped = null;
      }
      if (!shaped) return rebuild(bytes, headers);
      headers.delete("content-length");
      headers.set("content-type", "font/otf");
      return rebuild(shaped, headers);
    };
    const withheldImage = async (
      out: Response,
      buffered: ArrayBuffer | null,
    ): Promise<Response> => {
      const shell = (ok: boolean, extra?: Record<string, string>): Response =>
        new Response(null, { status: ok ? 200 : 404, statusText: "", headers: extra ?? {} });
      if (!out.ok) {
        if (buffered === null) void out.body?.cancel().catch(() => {});
        return shell(false);
      }
      let body = buffered;
      if (body === null) {
        const capped = await readCapped(out.body, MAX_ENTRY_BYTES);
        if (!capped.bytes) {
          void capped.rest.cancel();
          return shell(false);
        }
        body = capped.bytes.buffer;
      }
      const bytes = new Uint8Array(body);
      const dims = sniffImageDims(bytes);
      if (!dims) {
        if (looksLikeSvg(bytes)) {
          // An SVG has no raster dimensions to publish, so hand the body to the
          // engine, which parses it with usvg for its intrinsic size. Failing it
          // here made every cross-origin SVG icon zero-sized and a load error.
          // https://html.spec.whatwg.org/multipage/images.html#sourcing-out-of-band-images
          return new Response(body, {
            status: out.status,
            statusText: out.statusText,
            headers: scrubKitesurfNamespace(exposeHeaders(out.headers)),
          });
        }
        console.warn(
          `[ks-outbound] resource-type Image on a non-image body: ${forwardRequest.url}`,
        );
        return shell(false);
      }
      const key = putOpaqueImage(bytes, connectionId, props?.mainFrameId ?? "");
      if (!key) return shell(false);
      return shell(true, {
        [RESOURCE_KEY_HEADER]: key.toString(),
        [IMAGE_WIDTH_HEADER]: String(dims.width),
        [IMAGE_HEIGHT_HEADER]: String(dims.height),
      });
    };
    const exposeHeaders = (h: Headers): Headers => {
      if (!needsCorsCheck || isRedirect) return h;
      const filtered = scrubKitesurfNamespace(filterCorsResponseHeaders(h, credentialsInclude));
      if (emptyLocationRedirect) filtered.set("location", "");
      stampScriptSecurity(h, filtered);
      return filtered;
    };

    function stampScriptSecurity(source: Headers, out: Headers): void {
      if (resourceType !== "Script") return;
      const nosniff = source.get("x-content-type-options");
      if (nosniff) out.set(KITESURF_NOSNIFF_HEADER, nosniff);
      if (corsVerdict !== null) {
        out.set(KITESURF_CORS_VERDICT_HEADER, corsVerdict);
      }
    }

    // A data: response is basic-tainted in either mode: SRI applies to a data: script, and a data:
    // stylesheet's rules are readable, with or without crossorigin.
    const corsVerdict: "clean" | "opaque" | null =
      resourceType === "Stylesheet"
        ? !crossOriginNow ||
          isCorsExemptUrl(target) ||
          (stylesheetCorsMode === "cors" &&
            corsCheck(resp.headers, pageOrigin || "null", credentialsInclude) === null)
          ? "clean"
          : "opaque"
        : resourceType === "Script"
          ? !crossOriginNow || scriptCorsMode === "cors" || isCorsExemptUrl(target)
            ? "clean"
            : "opaque"
          : null;

    const stampSheetCors = (h: Headers): Headers => {
      if (corsVerdict === null) return h;
      const out = scrubKitesurfNamespace(h);
      out.set(KITESURF_CORS_VERDICT_HEADER, corsVerdict);
      stampScriptSecurity(h, out);
      return out;
    };

    const responseForCapturedBody = (
      out: Response,
      body: ArrayBuffer,
    ): Response | Promise<Response> => {
      if (reduceToOpaque) return opaqueResponse();
      if (withholdImage) return withheldImage(out, body);
      if (interceptFont) return shapedFont(out, body);
      if (shellRedirect) return redirectShell(out);
      if (!needsCorsCheck || isRedirect) {
        return new Response(body, {
          status: out.status,
          statusText: out.statusText,
          headers: stampSheetCors(out.headers),
        });
      }
      return corsFilteredResponse(out, body, exposeHeaders(out.headers));
    };

    if (
      (resourceType === "Image" || resourceType === "Media") &&
      !isRedirect &&
      resp.body !== null &&
      resp.status >= 200 &&
      resp.status <= 599
    ) {
      // Bound image/media bodies before Network capture so slow streams cannot pin the session.
      resp = new Response(withDeadline(resp.body, PIXEL_BODY_DEADLINE_MS), resp);
    }

    if (requestId && tracker) {
      const mimeType = resp.headers.get("content-type") ?? "";
      const contentLength = Number(resp.headers.get("content-length") ?? "0") || 0;
      const trimmedMime = (mimeType.split(";")[0] ?? "").trim() || "application/octet-stream";
      const record: CapturedTextRecord = {
        url: request.url,
        status: resp.status,
        statusText: resp.statusText,
        headers: headersToRecord(resp.headers),
        mimeType: trimmedMime,
        contentLength,
      };
      const complete = (bodyLength: number, body?: string): void => {
        tracker.completeRequest(requestId, {
          ...record,
          bodyLength,
          body,
          bodyBase64Encoded: false,
        });
      };
      // withholdImage and interceptFont read the bytes; the opaque and redirect shells drop them
      // but stay on this path, which keeps its single buffered behaviour.
      const needsBufferedBody = reduceToOpaque || withholdImage || interceptFont || shellRedirect;
      // An event stream ends when the page closes it, so capturing one would wait for an EOF
      // that never comes and starve the page's EventSource. Chrome reports no body for it either;
      // the response is completed at headers like any other unbuffered body.
      const eventStream =
        resourceType === "EventSource" || mimeEssence(mimeType) === "text/event-stream";
      const textBody =
        !eventStream && isTextLikeMime(mimeType) && resp.body !== null && tracker.retainsBodies()
          ? resp.body
          : null;
      // Buffer error-status and redirect text bodies before returning so Network.responseReceived
      // is emitted immediately even when the caller never reads the body. A redirect walker cancels
      // each hop's body, and a streaming body reports that cancel as net::ERR_ABORTED.
      if (textBody && !needsBufferedBody && resp.status < 300) {
        resp = new Response(streamCapturedTextBody(textBody, tracker, requestId, record), resp);
      } else if (textBody) {
        try {
          const capped = await readCapped(textBody, RESPONSE_BODY_BUFFER_CAP);
          if (capped.bytes) {
            const buf = capped.bytes.buffer;
            const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(buf);
            complete(contentLength || buf.byteLength, text);
            const capturedResponse = responseForCapturedBody(resp, buf);
            return capturedResponse instanceof Response ? capturedResponse : await capturedResponse;
          }
          const replay = new Response(capped.rest, {
            status: resp.status,
            statusText: resp.statusText,
            headers: resp.headers,
          });
          complete(contentLength);
          resp = replay;
        } catch {
          complete(contentLength);
        }
      } else {
        complete(contentLength);
      }
    }

    if (reduceToOpaque) return opaqueResponse();
    if (withholdImage) return await withheldImage(resp, null);
    if (interceptFont) return await shapedFont(resp, null);
    if (shellRedirect) return redirectShell(resp);
    if (!needsCorsCheck || isRedirect) {
      if (corsVerdict === null || resp.status < 200 || resp.status > 599) {
        if (corsVerdict === null) return resp;
        return corsFilteredResponse(resp, resp.body, scrubKitesurfNamespace(resp.headers));
      }
      return new Response(resp.body, {
        status: resp.status,
        statusText: resp.statusText,
        headers: stampSheetCors(resp.headers),
      });
    }
    return corsFilteredResponse(resp, resp.body, exposeHeaders(resp.headers));
  }
}

function opaqueResponse(): Response {
  return new Response(null, { status: 200, statusText: "", headers: {} });
}

export function corsFilteredResponse(
  resp: Response,
  body: BodyInit | null,
  headers: Headers,
): Response {
  if (resp.status >= 200 && resp.status <= 599) {
    return new Response(body, {
      status: resp.status,
      statusText: resp.statusText,
      headers,
    });
  }
  const carried = new Headers(headers);
  carried.set(CARRIED_STATUS_HEADER, String(resp.status));
  return new Response(body, {
    status: STATUS_CARRIER,
    statusText: resp.statusText,
    headers: carried,
  });
}

const RESPONSE_BODY_BUFFER_CAP = 256 * 1024;

interface CapturedTextRecord {
  url: string;
  status: number;
  statusText: string;
  headers: Record<string, string>;
  mimeType: string;
  contentLength: number;
}

// The page gets the response on headers, like a browser; the Network copy is taken from a tee of
// the body, so a long-lived stream cannot hold the fetch, or the page isolate, open. The capture
// stops at the cap and is cancelled, after which only the page branch pulls.
function streamCapturedTextBody(
  body: ReadableStream<Uint8Array>,
  tracker: NetworkEventTracker,
  requestId: string,
  record: CapturedTextRecord,
): ReadableStream<Uint8Array> {
  const [pageBranch, captureBranch] = body.tee();
  const pageReader = pageBranch.getReader();
  const captureReader = captureBranch.getReader();
  let recorded = false;

  const complete = (bodyLength: number, body?: string): void => {
    if (recorded) return;
    recorded = true;
    tracker.completeRequest(requestId, { ...record, bodyLength, body, bodyBase64Encoded: false });
  };
  const fail = (reason: string): void => {
    if (recorded) return;
    recorded = true;
    tracker.failRequest(requestId, reason);
  };

  // readCapped locks the stream it reads, so it reads this feed; the page's cancel ends the feed.
  const captureFeed = new ReadableStream<Uint8Array>({
    pull: (controller) => forwardChunks(captureReader, controller),
    cancel(reason) {
      return captureReader.cancel(reason).catch(() => {});
    },
  });

  const captureDone = readCapped(captureFeed, RESPONSE_BODY_BUFFER_CAP)
    .then((capped) => {
      if (capped.bytes === null) {
        void capped.rest.cancel().catch(() => {});
        if (capped.failure === "error") {
          fail("net::ERR_FAILED");
        } else {
          complete(record.contentLength);
        }
        return;
      }
      const buf = capped.bytes.buffer;
      const text = new TextDecoder("utf-8", { fatal: false, ignoreBOM: false }).decode(buf);
      complete(record.contentLength || buf.byteLength, text);
    })
    .catch(() => complete(record.contentLength));

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const { done, value } = await pageReader.read();
        if (done) {
          // Ensure the capture branch finishes recording the body before the page's read resolves.
          await captureDone;
          controller.close();
        } else if (value) {
          controller.enqueue(value);
        }
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      // Chrome reports a load the page aborted as loadingFailed, not loadingFinished.
      fail("net::ERR_ABORTED");
      void captureReader.cancel(reason).catch(() => {});
      return pageReader.cancel(reason);
    },
  });
}

async function forwardChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  controller: ReadableStreamDefaultController<Uint8Array>,
  onEnd?: () => void,
): Promise<void> {
  try {
    const { done, value } = await reader.read();
    if (done) {
      controller.close();
      onEnd?.();
    } else if (value) controller.enqueue(value);
  } catch (error) {
    controller.error(error);
    onEnd?.();
  }
}

function redirectShell(resp: Response): Response {
  const headers = new Headers();
  const location = resp.headers.get("location");
  if (location !== null) headers.set("location", location);
  return new Response(null, {
    status: resp.status,
    statusText: resp.statusText,
    headers,
  });
}

function scrubKitesurfNamespace(headers: Headers): Headers {
  const out = new Headers(headers);
  for (const name of [...out.keys()]) {
    if (name.startsWith("x-kitesurf-")) out.delete(name);
  }
  return out;
}

function blocked(message: string, reason: string): Response {
  return new Response(message, {
    status: 403,
    headers: {
      "x-kitesurf-blocked": reason,
      "content-type": "text/plain;charset=utf-8",
    },
  });
}

/** A URL safe for a diagnostic: no query, fragment or userinfo, so no capability token. */
function diagnosticUrl(href: string): string {
  try {
    const url = new URL(href);
    url.username = "";
    url.password = "";
    url.search = "";
    url.hash = "";
    return url.href;
  } catch {
    return "";
  }
}

/** A CORS rejection: the engine log keeps the reason and the stripped URL; a page-realm
 *  caller gets a generic body, since the detailed one names the blocked target. */
function corsBlocked(reason: string, href: string, detail: string, pageRealm: boolean): Response {
  console.warn(`[ks-outbound] cors ${reason} ${diagnosticUrl(href)}`);
  return blocked(pageRealm ? `kitesurf: blocked by CORS policy (${reason})` : detail, "cors");
}

function defaultPortForProtocol(protocol: string): string {
  switch (protocol) {
    case "http:":
      return "80";
    case "https:":
      return "443";
    case "ws:":
      return "80";
    case "wss:":
      return "443";
    case "ftp:":
      return "21";
    default:
      return "";
  }
}

function originKey(u: URL): string {
  let host = u.hostname.toLowerCase();
  if (host.endsWith(".") && host.length > 1) host = host.slice(0, -1);
  const port = u.port || defaultPortForProtocol(u.protocol);
  return `${u.protocol}//${host}:${port}`;
}

interface CorsFailure {
  reason: string;
  message: string;
}

function checkCorsResponse(
  resp: Response,
  pageOrigin: string,
  target: URL,
  credentialsInclude: boolean,
): CorsFailure | null {
  const requestOrigin = pageOrigin || "null";
  const reason = corsCheck(resp.headers, requestOrigin, credentialsInclude);
  if (reason === null) return null;
  const prefix = `kitesurf: Access to fetch at '${diagnosticUrl(target.href)}' from origin '${requestOrigin}' has been blocked by CORS policy: `;
  const aca = (resp.headers.get("access-control-allow-origin") ?? "").trim();
  switch (reason) {
    case "cors-missing-origin":
      return {
        reason,
        message:
          prefix + `No 'Access-Control-Allow-Origin' header is present on the requested resource.`,
      };
    case "cors-multiple-origins":
      return {
        reason,
        message:
          prefix +
          `The 'Access-Control-Allow-Origin' header contains multiple values '${aca}', but only one is allowed.`,
      };
    case "cors-wildcard-with-credentials":
      return {
        reason,
        message:
          prefix +
          `The value of the 'Access-Control-Allow-Origin' header must not be the wildcard '*' when the request's credentials mode is 'include'.`,
      };
    case "cors-credentials-not-allowed":
      return {
        reason,
        message:
          prefix +
          `The value of the 'Access-Control-Allow-Credentials' header in the response is '` +
          `${resp.headers.get("access-control-allow-credentials") ?? ""}' which must be 'true' ` +
          `when the request's credentials mode is 'include'.`,
      };
    default:
      return {
        reason,
        message:
          prefix +
          `The 'Access-Control-Allow-Origin' header has a value '${aca}' that is not equal to the supplied origin.`,
      };
  }
}

const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
  "(KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36";

const POST_DATA_CAP_BYTES = 8 * 1024 * 1024;

async function readBodyCapped(req: Request, capBytes: number): Promise<string | undefined> {
  const cl = Number(req.headers.get("content-length") ?? "");
  if (Number.isFinite(cl) && cl > capBytes) return undefined;
  const body = req.clone().body;
  if (!body) return undefined;
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > capBytes) {
          await reader.cancel().catch(() => {});
          return undefined;
        }
        chunks.push(value);
      }
    }
  } catch {
    return undefined;
  }
  const all = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    all.set(c, off);
    off += c.byteLength;
  }
  return new TextDecoder().decode(all);
}

interface BuildForwardRequestOptions {
  original: Request;
  resourceType: string;
  pageOrigin: string;
  extraHeaders: Record<string, string>;
  pageUrl?: string;
  referrerPolicy?: string;
  wbaHeaders?: Record<string, string>;
  corsMode?: boolean;
  /** The original headers came from page script; drop the ones it may not set. */
  pageRealm?: boolean;
  /** A top-level document walk carries its own Origin; never synthesize "null" when opaque. */
  suppressOpaqueDefaultOrigin?: boolean;
}

const FETCH_METADATA_HEADERS = [
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
  "sec-fetch-user",
];

export function buildForwardRequest({
  original,
  resourceType,
  pageOrigin,
  extraHeaders,
  pageUrl,
  referrerPolicy,
  wbaHeaders = {},
  corsMode = false,
  pageRealm = false,
  suppressOpaqueDefaultOrigin = false,
}: BuildForwardRequestOptions): Request {
  const headers = new Headers();
  for (const [k, v] of original.headers.entries()) {
    const lower = k.toLowerCase();
    if (lower.startsWith("x-kitesurf-")) continue;
    if (pageRealm && isForbiddenRequestHeader(lower, v)) continue;
    headers.set(k, v);
  }
  // Fetch Metadata is for potentially trustworthy URLs only, and a caller sets it once for a
  // whole redirect chain, so a plain-http hop of that chain goes out without it.
  if (!takesFetchMetadata(original.url)) {
    for (const name of FETCH_METADATA_HEADERS) headers.delete(name);
  }
  if (!headers.has("user-agent")) headers.set("user-agent", BROWSER_UA);
  if (!headers.has("accept")) headers.set("accept", defaultAcceptFor(resourceType));
  // The fetch shim adds Origin where Fetch requires it (non-GET, cross-origin); the
  // gateway keeps the header but supplies the committed value, not the page's.
  if (pageRealm && original.headers.has("origin")) headers.set("origin", pageOrigin || "null");
  if (!headers.has("origin") && !pageOrigin && !suppressOpaqueDefaultOrigin) {
    headers.set("origin", "null");
  }
  if (corsMode) headers.set("origin", pageOrigin || "null");
  const policy = parseReferrerPolicy(referrerPolicy);
  const requestReferrer = (() => {
    const raw = original.headers.get("x-kitesurf-referrer") ?? "";
    if (raw === "" || raw === "no-referrer") return raw;
    if (!pageOrigin) return "";
    try {
      return new URL(raw).origin === pageOrigin ? raw : "";
    } catch {
      return "";
    }
  })();
  if (
    !headers.has("referer") &&
    pageOrigin &&
    policy !== "no-referrer" &&
    requestReferrer !== "no-referrer"
  ) {
    const originOnly = pageOrigin.endsWith("/") ? pageOrigin : pageOrigin + "/";
    const carrier = (() => {
      if (!requestReferrer) return null;
      if (policy === "origin") return originOnly;
      try {
        const u = new URL(requestReferrer);
        u.hash = "";
        u.username = "";
        u.password = "";
        return u.href;
      } catch {
        return null;
      }
    })();
    const source = (() => {
      if (!pageUrl) return originOnly;
      try {
        return new URL(pageUrl).origin === pageOrigin ? pageUrl : originOnly;
      } catch {
        return originOnly;
      }
    })();
    const referer = carrier ?? determineReferrer(source, original.url, policy);
    if (referer) headers.set("referer", referer);
  }
  if (!headers.has("accept-language")) headers.set("accept-language", "en-US,en;q=0.9");
  let sameOrigin = false;
  if (pageOrigin) {
    try {
      sameOrigin = new URL(original.url).origin === new URL(pageOrigin).origin;
    } catch {
      sameOrigin = false;
    }
  }
  for (const [k, v] of Object.entries(extraHeaders)) {
    const lower = k.toLowerCase();
    // Restrict CDP extra Authorization and Cookie headers to same-origin requests.
    if (!sameOrigin && (lower === "authorization" || lower === "cookie")) {
      continue;
    }
    headers.set(k, v);
  }
  headers.set(
    "accept-encoding",
    decodableAcceptEncoding(headers.get("accept-encoding"), headers.has("range")),
  );
  for (const [k, v] of Object.entries(wbaHeaders)) {
    headers.set(k, v);
  }
  return new Request(original.url, {
    method: original.method,
    headers,
    body: original.body,
    redirect: "manual",
    signal: original.signal,
  });
}

const ACCEPT_ENCODING = "gzip, br";
const DECODABLE_CODINGS = new Set(["gzip", "br", "identity"]);

export function decodableAcceptEncoding(value: string | null, hasRange: boolean): string {
  if (value !== null && value.split(",").every(acceptsOnlyDecodable)) {
    return value;
  }
  return hasRange ? "identity" : ACCEPT_ENCODING;
}

function acceptsOnlyDecodable(entry: string): boolean {
  const [coding = "", ...params] = entry.trim().toLowerCase().split(";");
  if (DECODABLE_CODINGS.has(coding.trim())) return true;
  return params.some((p) => /^\s*q\s*=\s*0(\.0{0,3})?\s*$/.test(p));
}

function defaultAcceptFor(resourceType: string): string {
  switch (resourceType) {
    case "Stylesheet":
      return "text/css,*/*;q=0.1";
    case "Image":
      return "image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8";
    case "Font":
      return "*/*";
    case "Media":
      return "*/*";
    case "Script":
      return "*/*";
    case "Document":
      return "text/html,application/xhtml+xml,application/xml;q=0.9,image/webp,*/*;q=0.8";
    default:
      return "*/*";
  }
}
