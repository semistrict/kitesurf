// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Defines CDP wire types and per-connection browser, target, frame, and session state.

import type { Protocol } from "devtools-protocol";
import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping";
import type { CdpResultlessReplyExtensions } from "./protocol-extensions.ts";
import type { NetworkEventTracker } from "./network-events.ts";
import type { DynamicWorkerBudget, WorkerLease } from "../eval/worker-budget.ts";
import type { DedicatedWorkers } from "./dedicated-workers.ts";
import type { PrespawnedFrame } from "../eval/oopif-render.ts";
import type { LearnedScripts } from "../eval/learned-scripts.ts";
import type { DiagSpanTracker } from "./diag-spans.ts";
import type { SandboxOutboundOverride } from "../eval/outbound.ts";
import type { WheelQueue } from "./wheel-queue.ts";
import type { StyleCache } from "./style-cache.ts";
import type { FontProfile } from "./font-profile.ts";

export type CdpMethod = keyof ProtocolMapping.Commands;

export const CDP_COMMAND_UNHANDLED = Symbol("cdp-command-unhandled");

export type CdpParamsOf<M extends CdpMethod> = ProtocolMapping.Commands[M]["paramsType"][0];

export type CdpResultOf<M extends CdpMethod> = ProtocolMapping.Commands[M]["returnType"];

/** A handler's result. The protocol types a command with no result as void; Chrome sends {}. */
export type CdpReplyBody<M extends CdpMethod> = [CdpResultOf<M>] extends [void]
  ? M extends keyof CdpResultlessReplyExtensions
    ? CdpResultlessReplyExtensions[M]
    : Record<string, never>
  : CdpResultOf<M>;

type Unvalidated<P> = P extends object ? { [K in keyof P]?: unknown } : P;

type CdpRequestMap = {
  [M in CdpMethod]: {
    id: number;
    method: M;
    params?: M extends `Kitesurf.${string}` ? Unvalidated<CdpParamsOf<M>> : CdpParamsOf<M>;
    sessionId?: string;
  };
};

export type CdpRequestOf<M extends CdpMethod> = CdpRequestMap[M];

export type CdpRequest = CdpRequestMap[CdpMethod];

export interface CdpSuccess {
  id: number;
  result: unknown;
  sessionId?: string;
}

/** A result already serialized to JSON. `T` is the shape the pieces encode. */
export class RawJsonResult<T = unknown> {
  constructor(
    readonly pieces: readonly string[],
    /** The parsed result, for in-process callers; a result may parse cheaper than its text. */
    readonly parse: () => T = () => JSON.parse(pieces.join("")),
  ) {}
}

export interface CdpError {
  id: number;
  error: { code: number; message: string };
  sessionId?: string;
}

export type CdpResponse = CdpSuccess | CdpError;

export interface CdpEnvelopeError {
  id: unknown;
  error: { code: number; message: string };
}

/**
 * Validates the JSON envelope only; command handlers must still validate their parameters.
 * Parse and envelope errors return CDP error replies instead of throwing.
 */
export function parseCdpRequest(
  text: string,
): { ok: true; request: CdpRequest } | { ok: false; error: CdpEnvelopeError } {
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch (err) {
    return {
      ok: false,
      error: { id: 0, error: { code: -32700, message: "Parse error: " + String(err) } },
    };
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) {
    return { ok: false, error: { id: 0, error: { code: -32600, message: "Invalid Request" } } };
  }
  for (const key of ["params", "sessionId"]) {
    if (Reflect.get(message, key) === null) Reflect.deleteProperty(message, key);
  }
  const id: unknown = Reflect.get(message, "id");
  const method: unknown = Reflect.get(message, "method");
  const params: unknown = Reflect.get(message, "params");
  const sessionId: unknown = Reflect.get(message, "sessionId");
  if (
    typeof id !== "number" ||
    typeof method !== "string" ||
    (params !== undefined &&
      (typeof params !== "object" || params === null || Array.isArray(params))) ||
    (sessionId !== undefined && typeof sessionId !== "string")
  ) {
    return {
      ok: false,
      error: { id: id ?? 0, error: { code: -32600, message: "Invalid Request" } },
    };
  }
  return { ok: true, request: message as CdpRequest };
}

export type CdpEvent = {
  [M in keyof ProtocolMapping.Events]: ProtocolMapping.Events[M] extends [infer P]
    ? { method: M; params: P; sessionId?: string }
    : { method: M; params?: Record<string, never>; sessionId?: string };
}[keyof ProtocolMapping.Events];

export type EventEmitter = (event: CdpEvent) => void;

/**
 * One CDP client (one WebSocket) on a browser session: the state Chrome keeps per DevTools
 * client, not per browser. Everything the clients share stays on BrowserState.
 */
export interface CdpClientState {
  // Page mode treats the socket as the page's own session; browser mode exposes page targets.
  readonly connectionMode: "page" | "browser";
  autoAttach: boolean;
  flatten: boolean;
}

export interface BrowserState {
  targets: Map<string, TargetState>;
  sandboxOutbound: SandboxOutboundOverride;
  cookies: CookieJar;
  contexts: Map<string, { cookieJar: CookieJar; localStorage: LocalStorage }>;
  // The default context's localStorage, shared by its pages across navigations.
  localStorage: LocalStorage;
  nextBrowserContextId: number;
  screencasts: Map<string, ScreencastState>;
  styleCache: StyleCache;
  imageCache: Map<string, { bytes: Uint8Array; contentType: string; fetchedAt: number }>;
  networkEvents: NetworkEventTracker;
  layoutMode: "full" | "off";
  cdpDebug: boolean;
  isolateCapOverrides?: PageIsolateCapOverrides;
  // Page.addScriptToEvaluateOnNewDocument sent without a session id is not
  // target-scoped; it applies to every target the connection opens.
  preNavScripts: Map<string, string>;
  learnedInsertedScripts: LearnedScripts;
  pendingBindings: Set<string>;

  darkColorScheme?: boolean;

  execContextSeq: number;
  runtimeEnabledSessions: Set<string>;
  workerBudget: DynamicWorkerBudget;
  dedicatedWorkers: DedicatedWorkers;
  skipSpeculativeRaster: boolean;
  skipPartialRaster: boolean;
  fontDefer: boolean;
  fontProfile: FontProfile;
  engineSessionId: string | null;
  wsClosing: boolean;
  onPaintDirty?: (targetId: string) => void;

  attributionHeaders: Record<string, string>;
}

export interface ScreencastState {
  format: "jpeg" | "png";
  quality: number;
  maxWidth: number;
  maxHeight: number;
  everyNthFrame: number;
  pollIntervalMs: number;
  maxInFlight: number;
  wheelQueue: WheelQueue;
  ownerSessionId: string | undefined;
  configurationVersion: number;
  appliedConfigurationVersion: number;
  lastAckedSeq: number;
  wake?: () => void;
  paintDirty?: boolean;

  frameSeq: number;
  lastRenderedMutationSeq: number;
  pendingAckSessionId: number | null;
  pendingAckSetAt: number;
  stopped: boolean;
  consecutiveRenderFailures: number;
  lastRenderError: string | null;
  framesDropped: number;
}

import type { DomHandle, DocScan } from "../wasm.ts";
import type { PageScriptStub, PageIsolateCapOverrides } from "../eval/page-script.ts";
import type { PageSession } from "./page-session.ts";
import type { CookieJar } from "../cookies.ts";
import type { LocalStorage } from "../state/local-storage.ts";

// One navigation's child-frame admission, shared by every branch and depth: registered child
// frames and the parse input their retained DOMs charged. A frame refunds its charge when its
// DOM is released.
export interface ChildFrameBudget {
  frames: number;
  // Bytes read for the retained child documents.
  bytes: number;
  framesWarned: boolean;
  bytesWarned: boolean;
}

export interface FrameState {
  frameId: string;
  parentFrameId: string | null;
  loaderId: string;
  url: string;
  // The iframe's sandbox attribute content for a child frame, parsed and intersected with every
  // ancestor's active restrictions. A main frame has no owner and no restrictions.
  sandbox: SandboxRestrictions;
  // Static srcdoc content wins over src; null when the iframe has no srcdoc attribute.
  srcdoc: string | null;
  // The document base URL for relative URLs. It differs from url for a srcdoc child, whose url is
  // about:srcdoc but whose base is the embedder's document URL.
  baseUrl?: string;
  // A child frame's iframe name and id attributes, from which Page.Frame derives its name. Main
  // frames leave both unset, because Chrome never reports a name for them.
  name?: string;
  ownerElementId?: string;
  securityOrigin: string;
  mimeType: string;
  // Nested frames apply their own response policy to descendant requests.
  referrerPolicy?: string | null;
  // A terminal response refused embedding by frame-ancestors or X-Frame-Options. Sticky for this
  // document, so a budget retry never fetches it again.
  framePolicyBlocked?: boolean;
  ownerBackendNodeId: number;
  lifecycle: "init" | "dcl" | "load";
  detached: boolean;
  sessions: Set<string>;
  dom: DomHandle | null;
  /** Parse input this frame's `dom` charged to `domBudget`, refunded when the DOM is released. */
  domBytes?: number;
  domBudget?: ChildFrameBudget;
  isCrossOrigin: boolean;
  hasScript: boolean;
  pendingLoad: Promise<void> | null;
  delaysLoadEvent: boolean;
  readyState: "loading" | "interactive" | "complete";
  pageScript: PageScriptStub | null;
  // The final document URL associated with the installed OOPIF isolate.
  pageScriptUrl: string | null;
  // The sandbox snapshot the installed isolate was sealed with, kept until teardown so an old
  // document's messages and unload use the restrictions it actually ran under.
  pageScriptSandbox?: SandboxRestrictions;
  pageScriptLease?: WorkerLease | null;
  oopifBlocked?: boolean;
  /** Sticky host-blocker refusal; never retried when worker budget frees. */
  requestBlocked?: boolean;
  lastRenderSeq: number;
  execContextId: number;
  pendingPostMessages?: Array<Record<string, unknown>>;
  oopifSpawning?: boolean;
  oopifPrespawn?: {
    url: string;
    sandbox: SandboxRestrictions;
    ancestorOrigins: CommittedOrigin[];
    promise: Promise<PrespawnedFrame | null>;
    // Set when the prespawn refused the document, so the pipeline does not fetch it again.
    refused?: boolean;
  };
}

export interface StyleSheetEntry {
  ownerNodeId: number;
  rev: number;
  text: string;
  isInline: boolean;
  sourceURL: string;
  origin: "regular" | "user-agent" | "injected" | "inspector";
  // The page cannot read this sheet's rules, so its text came from the engine's own fetch and
  // is parsed in the engine. Absent for text the page already owns.
  opaqueText?: boolean;
  // The parse caps warn once per sheet, not once per isolate, so nothing survives the connection.
  warnedRulesCap?: boolean;
  warnedDeclarationsCap?: boolean;
  parsed: ParsedStyleSheet | null;
}

import type { ParsedStyleSheet } from "@kitesurf/jsrpc-types/query-dom";
import type { SandboxRestrictions } from "@kitesurf/script-gate";
import type { CommittedOrigin } from "@kitesurf/jsrpc-types/frame-origin";
export type { ParsedStyleSheet, SandboxRestrictions };

export interface NavigationHistoryEntry {
  id: number;
  url: string;
  userTypedURL: string;
  title: string;
  transitionType: Protocol.Page.TransitionType;
}

export interface TargetState {
  targetId: string;
  type: "page" | "browser";
  browserContextId?: string;
  sessions: Set<string>;
  url: string;
  title: string;
  html: string;
  // The source was dropped once PageScript owned a large document, so a later fallback read
  // must fail rather than report an empty page.
  fallbackHtmlReleased: boolean;
  dom: DomHandle | null;
  docScan: DocScan | null;
  domEpoch: number;
  loaderId: string;
  frameId: string;
  isolatedWorlds?: Array<{ name: string; frameId: string; id: number }>;
  defaultContextId: number;
  retiredContextIds?: Set<number>;
  pendingNavAbort?: AbortController | null;
  // Applied to subresource and child-frame requests for this document.
  docReferrerPolicy?: string | null;
  // The live document's URL and Referrer-Policy. A navigation in flight or one that failed
  // leaves them alone, where it has already overwritten url and docReferrerPolicy.
  committedDocument?: { url: string; referrerPolicy: string | null };
  docReferrer?: string | null;
  docCsp?: string | null;
  docCspReportOnly?: string | null;
  docCharset?: string | null;
  docContentType?: string | null;
  // Whether the committed document's COOP/COEP headers make it cross-origin isolated. Reset on
  // every new navigation.
  crossOriginIsolated?: boolean;
  blankReady?: Promise<void> | null;
  frames: Map<string, FrameState>;
  pageScript: PageScriptStub | null;
  // The url the page isolate was sealed with. Page.navigate moves target.url to the next
  // document before it retires the isolate, so writes from the isolate's unload use this url.
  pageScriptUrl?: string;
  pageSession?: PageSession;
  pageScriptLease: WorkerLease | null;
  // Detached about:blank holder being retired concurrently with Page.navigate prefetches,
  // kept reachable so Target.closeTarget and WS close can immediately kill it.
  retiringPageScript?: {
    pageScript: PageScriptStub | null;
    pageScriptLease: WorkerLease | null;
  } | null;
  navigateGeneration: number;
  wheelTeardownDepth: number;
  // A navigation an input started and replied before; the next input waits for it, so it never
  // lands in the document being retired.
  inputNavigation?: Promise<void>;
  isolateLimitReportedGen?: number;
  navigationHistory: NavigationHistoryEntry[];
  navigationHistoryIndex: number;
  navigationHistoryScroll: Map<number, { x: number; y: number }>;
  nextNavigationHistoryId: number;
  viewportWidth: number | null;
  viewportHeight: number | null;
  viewportMobile: boolean;
  // Emulated device pixel ratio. Rendering stays in CSS pixels, but Playwright
  // divides a `scale: "css"` screenshot's clip scale by it.
  deviceScaleFactor: number;
  screencastConfigurationBarrier: Promise<void>;
  screencastConfigurationVersion: number;
  emulatedMedia: "screen" | "print";
  scriptExecutionDisabled: boolean;
  emulatedDarkColorScheme?: boolean;
  refetchOnPushState: boolean;
  autoReloadUrl: string | null;
  autoReloadCount: number;
  lastLoadAt: number;
  layoutMode: "full" | "off";
  compiledScripts: CompiledScriptMeta[];
  // Page.addScriptToEvaluateOnNewDocument is session-scoped in CDP: a script
  // added on a page session belongs to that target and dies with it, never to
  // a later target.
  preNavScripts: Map<string, string>;
  debuggerEnabledSessions: Set<string>;
  domEnabledSessions: Set<string>;
  // The sessions with DOMStorage enabled, each with its frame, or null for the page's session.
  domStorageSessions: Map<string, FrameState | null>;
  sessionStorage?: LocalStorage; // the tab's, made by its first http(s) navigation
  cssEnabledSessions: Set<string>;
  webmcpSessions: Set<string>;
  webmcpEnableRevisions: Map<string, number>;
  webmcpWatchRevision: number;
  webmcpAnnouncedTools: Map<string, Map<string, string>>;
  styleSheets: Map<string, StyleSheetEntry>;
  nextStyleSheetRev: Map<number, number>;
  lastNavigatePhases: Record<string, number> | null;
  diagSpans?: DiagSpanTracker | null;
  screencastAckCount?: number;
  extraHttpHeaders: Record<string, string>;
  userAgentOverride: string;
}

export interface CompiledScriptMeta {
  scriptId: string;
  url: string;
  hasSourceURL: boolean;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  length: number;
  hash: string;
  sourceMapURL: string;
  isModule: boolean;
  source?: string;
}

export const ISOLATED_WORLD_CONTEXT_ID = 2;

export const SKIP_SPECULATIVE_RASTER_HEADER = "x-kitesurf-skip-raster";

export function makeTargetId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}

export function makeSessionId(): string {
  return crypto.randomUUID().replace(/-/g, "");
}
