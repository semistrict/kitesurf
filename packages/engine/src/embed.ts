// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Stable surface for Workers that wrap the engine; anything not exported here is internal.

// Re-export the loopback entrypoints directly from ./eval/* so embedders don't pull in
// Kitesurf's standalone Hono HTTP server (./index.ts).
export { SandboxOutbound } from "./eval/outbound.ts";
export { PageScriptTail } from "./eval/page-script-tail.ts";
// Wrapping Workers must re-export `PageIsolateHost` under this name so
// `ctx.exports.PageIsolateHost` hosts dynamic isolates in their own loopback IoContext.
export { PageIsolateHost } from "./eval/page-isolate-host.ts";
export { DeniedOutbound } from "./eval/denied-outbound.ts";
export { SpanSink } from "./eval/span-sink.ts";
export { DEFAULT_ENGINE_HOST } from "./host.ts";
export type { EngineHost, ConnectionOptions } from "./host.ts";
export type { FontProfile } from "./cdp/font-profile.ts";
export { resolveSessionStore } from "./host.ts";
export { MemorySessionStore, isStoredBytes, isStoredString } from "./state/session-store.ts";
export type { SessionStore, StoreGuard, StoreStats, StoreTable } from "./state/session-store.ts";
export type { BlockableRequest, RequestBlocker, RequestBlockVerdict } from "./request-blocker.ts";
export type { ResourceType } from "./cdp/network-events.ts";
export { SESSION_ID_HEADER, resolveEntrypoint } from "./observability.ts";
export type {
  SessionEntrypoint,
  SessionTelemetry,
  TelemetryEvent,
  TelemetryFactory,
  TelemetryInit,
} from "./observability.ts";
export type { DynamicWorkerKind, WorkerLeaseStats } from "./eval/worker-budget.ts";
export { traceSpan } from "./tracing.ts";
export type { Tracer } from "./tracing.ts";
export { armLocalTracing, localTraceparentHeader } from "./tracing-local.ts";
export { handleWebSocket, BrowserSession, parseConnectionParams } from "./cdp/connection.ts";
export type { BrowserSessionOptions, ConnectionParams } from "./cdp/connection.ts";
export { dispatch } from "./cdp/dispatch.ts";
export { createPageTarget, closeTargetInternal, ensureBrowserTarget } from "./cdp/target.ts";
export { getImageBytes, getFontBytes, ENGINE_KEY_MARKER } from "./eval/resource-store.ts";
export { inflateFontToSfnt } from "./wasm.ts";
export { DEFAULT_FONT_PROFILE, FONT_PROFILES } from "./cdp/font-profile.ts";
export { parseCdpRequest, SKIP_SPECULATIVE_RASTER_HEADER } from "./cdp/types.ts";
export type { BrowserState, CdpRequest, CdpResponse } from "./cdp/types.ts";
export { arrivalOf } from "./cdp/arrival.ts";
export { ensurePageScript } from "./cdp/dom.ts";
export { handleInput } from "./cdp/input.ts";
export type { HandleInputOptions } from "./cdp/input.ts";
export { buildTree } from "./cdp/accessibility.ts";
export type { AxNode, BuiltTree, DomNode } from "./cdp/accessibility.ts";
export { handlePage, mainFrame } from "./cdp/page.ts";
export { sessionOf, stubQueryDom } from "./cdp/page-session.ts";
export type { PageSession } from "./cdp/page-session.ts";
export type { DispatchCtx, EngineCdpCommandExtension, SessionContext } from "./cdp/dispatch.ts";
export type { CdpClientState, TargetState } from "./cdp/types.ts";
export { makeWallClock } from "./eval/host-clock.ts";
export { isRecord, isStringArray, oneOf } from "./guards.ts";
export { clampSide, clampViewport, MAX_PIXELS, MAX_SIDE, MIN_DIM } from "./cdp/viewport.ts";
export { compileOutboundFilters, shouldBlock } from "./cdp/outbound-filter-registry.ts";
export { rateLimited, warnLimiterFailure, isRateLimitedEntrypoint } from "./rate-limit.ts";
export type { AttributionTailProps } from "./eval/attribution-tail.ts";
export type { ExternalOutbound } from "./eval/external-outbound.ts";
export { classifyOrigin, parseKsErrLine } from "./engine-errors.ts";
export type { ErrorOrigin, TailExceptionReport } from "./engine-errors.ts";
