// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// PageScript loaded-worker entrypoint for navigation, evaluation, and CDP session methods.
// Each generation runs in one pinned JSRPC session; returns must be plain data or bytes, because a
// returned function becomes a live capability that extends the session.

import { WorkerEntrypoint, RpcTarget, abortIsolate } from "cloudflare:workers";
import { pdfScenePages } from "./pdf-stream.ts";
import { createFrameBitmapDeliveryGate } from "./frame-bitmap-gate.ts";
import type {
  ArgSpec,
  CallFunctionOnOptions,
  ClearFrameBitmapParams,
  CompileScriptReply,
  DeliverMessageParams,
  DrainConsoleReply,
  EvalOptions,
  EvalResult,
  FrameBitmapParams,
  FrameBitmapReply,
  IframeContentParams,
  KeyDispatchReply,
  KeyEventInit,
  LoadCompletion,
  MouseDispatchReply,
  MouseEventInit,
  NavigateOptions,
  NavigateSummary,
  OkReply,
  NavigateSource,
  PageScriptMethod,
  PageScriptReply,
  PageScriptSession,
  PageScriptWireParams,
  PropertyDescriptor,
  ReceivedSessionInit,
  RetainedPageScriptSessionTarget,
  RunScriptReply,
  WireMeta,
  UnloadReply,
  UpstreamMessage,
  WebStorageParams,
  WebStorageReply,
} from "@kitesurf/jsrpc-types/page-script";
import {
  SANDBOX_ALLOW_ALL,
  committedOriginOfUrl,
  embeddingPolicyVerdict,
  intersectSandbox,
  parseSandboxAttribute,
  type SandboxRestrictions,
} from "@kitesurf/script-gate";
import type { CommittedOrigin } from "@kitesurf/jsrpc-types/frame-origin";
import type { RenderPort as RenderPortContract } from "@kitesurf/jsrpc-types/page-renderer";
import type { WorkerEventParams } from "@kitesurf/jsrpc-types/dedicated-worker";
import { deliverWorkerEvent } from "./dedicated-worker.ts";
import type {
  FormStateSnapshot,
  PendingImageDrain,
  QueryDomArgs,
  QueryDomMethod,
  QueryDomResult,
} from "@kitesurf/jsrpc-types/query-dom";

import {
  importModule,
  startupCdpDebug,
  startupLagWatchdog,
  startupHasClassicAsync,
  startupHasPreNav,
  startupHasClassicRegular,
  startupInputSnapshot,
  startupResourceDrainQuietTurns,
  startupModuleScriptCount,
  startupModuleScriptUrls,
  startupPixelFree,
  startupScriptDescriptors,
  startupUserAgent,
  startupReferrer,
  startupReferrerPolicy,
  coreWasmMemory,
  getCoreWasmMemoryBytes,
  getCoreWasmMemoryInitialBytes,
} from "./startup-probe.ts";
import {
  armPaintWake,
  getInternalState,
  type BundleDiag,
  type IframePost,
  sendUpstreamEvent,
  takeDocumentReopened,
  registerUpstreamSender,
  clearUpstreamSender,
} from "./internal-state.js";
import { determineReferrer, parseReferrerPolicy } from "@kitesurf/script-gate/referrer-policy";
import { invokeSessionMethod } from "./session-methods.ts";
import { webStorage } from "./storage-buckets.ts";
import {
  cancelSessionResponseBodies,
  clearSessionOutbound,
  setSessionOutbound,
} from "./session-outbound.ts";
import {
  installResourceFetchBridge,
  fetchResource,
  fetchTextResource,
  fontsIdle,
  fontsInflightCount,
  resolveFontUrlData,
  fontUrlForKey,
  getStylesheetDeliverySeq,
  inflightStartedAt,
  externalSheetRulesForNode,
  resourceCacheStyles,
  blockingInflightCount,
  imageInflightUrls,
  reevaluateDeferredUrls,
  isImageInflight,
  resourceInflight,
  waitForInflightZero,
  nextResourceSettle,
  snapshotFetchStats,
  stylesheetCors,
} from "./resource-fetch.ts";
import { resolveExternalSvgSprites, startLateSpriteSweep } from "./svg-sprites.ts";
import {
  drainWrittenScripts,
  evalInsertedOnBoa,
  isInShadowTree,
  queueWrittenScript,
  runInsertedExternalScript,
  setModulePreloadPins,
} from "./inserted-scripts.ts";
import {
  editContentEditable,
  editingEvent,
  editingHostOf,
  type EditInputType,
} from "./contenteditable-input.ts";
import {
  inlineHandlerAllowed,
  inlineHandlersRun,
  inlineInsertDecisionSync,
  insertedScriptAllowed,
  reportBlocked,
  reportOnly,
  setNavigationScriptPolicy,
} from "./script-policy.ts";

import {
  SyncFunction,
  anchorHrefAttribute,
  findAnchorAncestor,
  findAnchorUnderPoint,
  findFocusableAncestor,
  findSvgAnchorAtPoint,
  packBoaResult,
  runExpression,
} from "./eval-helpers.ts";
import { installFetchShim, pageOriginFromUrl } from "./fetch-shim.ts";
import { drainEvalResult, type EvalResultBody } from "./eval-results.ts";
import {
  drainCdpMutations,
  drainConsole,
  installConsoleWrapper,
  resetConsoleBuffer,
} from "./console-buffer.ts";
import {
  drainExceptions,
  pushException,
  resetExceptionBuffer,
  setExceptionPushedHook,
} from "./exception-buffer.ts";
import { installPromiseRejectionEvents } from "./promise-rejection-events.ts";
import {
  computedStyleForAuthId,
  computedStyleValueForAuthId,
  cascadeSeq,
  documentScrollSize,
  ensurePaintDom,
  geometryDom,
  invalidatePaintDom,
  discoverFontFaces,
  loadFontFaces,
  takePaintPrep,
  paintPrepStats,
  layoutResolveStats,
  rectWithScrollOffset,
  renderSceneRawPooled,
  scrollBy,
  setScrollOffset,
} from "./paint.ts";
import { installLagWatchdog } from "./lag-monitor.ts";
import {
  drainScriptSettleMicrotasks,
  drainSettleMicrotasks,
  NativePromise,
  nativeSetTimeout,
  nativeSleep,
  yieldToPageTasks,
} from "./native-scheduling.ts";
import { encodeSelectorBytes, splitSelectorList, trimSelector } from "./selectors.ts";
import {
  compileScriptEntry,
  getCompiledScript,
  lookupHandle,
  lookupHandleFrame,
  mintHandle,
  releaseHandle,
  setIsolateStamp,
} from "./handles.ts";
import { drainInitShims, installInitShims } from "./init-shims.ts";
import { deferShimStats, drainDeferParked, installDeferShim } from "./defer-shim.ts";
import { isNativeUint8Array, nativeApply, responseHeaderGet } from "./native-http.ts";
import { captureTrustedFetch, trustedFetch } from "./trusted-fetch.ts";
import {
  awaitDeferredFontBytes,
  awaitDeferredFonts,
  deferredDegradedReads,
  demandDeferredFonts,
  ensureFontsRegistered,
  emojiPendingPromise,
  cjkPendingPromise,
  demandFacesForScriptText,
  noteNavigateText,
  scanFacesPending,
  scriptPendingPromises,
  symbolPendingPromises,
  fontDeferActive,
  startFontPrefetch,
  forceMonoFace,
  fontLoaderMode,
  setAuthorFontUpgradeHook,
  setFontUpgradeCallback,
  upgradePendingPromise,
  upgradeToFullFonts,
} from "./font-loader.ts";
import { navigateSourceFromScan, releaseNavigateSource } from "./source-scan.ts";

// The UA stylesheet text, cached by the first enumerateStyleSheets query;
// it never changes within an isolate.
let uaStylesheetText: string | undefined;

const SESSION_CLOSED_ERROR = new Error("PageScript session closed");
let sessionClosing = false;
let resolveSessionClosing = () => {};
const sessionClosingSignal = new NativePromise<void>((resolve) => {
  resolveSessionClosing = resolve;
});

const frameBitmapDeliveryGate = createFrameBitmapDeliveryGate(applyFrameBitmap);

// A navigation's request must carry the cookies its document stored first, and a document still
// being navigated to has no published stub for the engine to drain them from.
function withNavigationCookies(message: UpstreamMessage): UpstreamMessage {
  const navigates =
    message.event === "kitesurf.formSubmitNavigate" ||
    (message.event === "kitesurf.navigatedWithinDocument" && message.params.kind === "navigate");
  if (!navigates) return message;
  const cookieWrites = state.drainCookieWrites();
  if (cookieWrites.length === 0) return message;
  return { ...message, params: { ...message.params, cookieWrites } } as UpstreamMessage;
}

function applyFrameBitmap(params: FrameBitmapParams): FrameBitmapReply {
  if (!isObjectRecord(params)) return { ok: false, rc: -1, error: "bad args" };

  // Wire params arrive untyped, so every field is re-checked before the wasm call.
  const ownerBackendNodeId: unknown = params.ownerBackendNodeId;
  const width: unknown = params.width;
  const height: unknown = params.height;
  const rgba: unknown = params.rgba;
  if (
    typeof ownerBackendNodeId !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !isNativeUint8Array(rgba)
  ) {
    return { ok: false, rc: -1, error: "bad args" };
  }

  if (!state.dom || typeof nativeSetIframeImage !== "function") {
    return { ok: false, rc: -1, error: "dom missing" };
  }

  try {
    const resultCode = nativeApply(nativeSetIframeImage, state.dom, [
      ownerBackendNodeId,
      width,
      height,
      rgba,
    ]);
    if (resultCode === 0) {
      try {
        getInternalState().damageNodes.add(ownerBackendNodeId | 0);
      } catch {}
    }
    return { ok: resultCode >= 0, rc: resultCode };
  } catch (e) {
    return {
      ok: false,
      rc: -1,
      error: e instanceof Error ? e.message : String(e),
    };
  }
}

function afterFontUpgrade(): void {
  try {
    state.dom?.fontsUpgraded?.();
  } catch {}
  try {
    const internalState = getInternalState();
    internalState.mutationSeq = (internalState.mutationSeq | 0) + 1;
    internalState.lastMutationAt = Date.now();
  } catch {}
  try {
    invalidatePaintDom();
  } catch {}
}
setFontUpgradeCallback(afterFontUpgrade);

setAuthorFontUpgradeHook(async () => {
  const MAX_FONT_UPGRADE_ERROR_URL_CHARS = 80;
  const dom = state.dom;
  if (!dom || typeof dom.pendingAuthorFontUpgrades !== "function") return;
  let urls: string[] = [];
  try {
    urls = dom.pendingAuthorFontUpgrades() ?? [];
  } catch {}
  const fetched = await Promise.all(
    urls.map(async (url) => {
      try {
        return [url, await resolveFontUrlData(url)] as const;
      } catch (e) {
        console.warn(
          `[kitesurf-fonts] author upgrade fetch ${url.slice(0, MAX_FONT_UPGRADE_ERROR_URL_CHARS)} failed:`,
          String(e),
        );
        return [url, null] as const;
      }
    }),
  );
  for (const [url, bytes] of fetched) {
    if (!bytes || bytes.length === 0) continue;
    try {
      upgradeAuthorFontFace(url, bytes);
    } catch (e) {
      console.warn(
        `[kitesurf-fonts] author upgrade swap ${url.slice(0, MAX_FONT_UPGRADE_ERROR_URL_CHARS)} failed:`,
        String(e),
      );
    }
  }
});

ksInternals.demandFontOutlines = (): Promise<void> | null => {
  if (fontLoaderMode() !== "lazy") return null;
  return upgradeToFullFonts();
};
import { packException, packResult } from "./pack.ts";
import {
  dispatchLifecycle,
  extractScripts,
  findParserScript,
  planScripts,
  scriptsInScanOrder,
  runAsyncPhase,
  runModulePhase,
  runRegularPhase,
} from "./scripts.ts";
import {
  DEFAULT_VIEWPORT_HEIGHT_PX,
  DEFAULT_VIEWPORT_WIDTH_PX,
  ksEventCtors,
  ksGlobal,
  shimEventCtor,
  state,
} from "./state.ts";
import { sanitizeCdpNodeTree } from "./cdp-nodes.ts";
import type { ShimElement } from "./types.ts";
import {
  intersectionObserverStats,
  recheckIntersectionObservers,
} from "./intersection-observer.ts";
import { reportEngineError } from "./engine-error.ts";
import { setTailToken, writeIsolateKillLine } from "./tail-channel.ts";
import { installWasmTerminatedHandler } from "./wasm-crash.ts";
import { armTransitionDrain, isAnimating } from "./transitions.ts";
import {
  hasPendingAnimationFrames,
  beginRafDriverTurn,
  endRafDriverTurn,
  nextTimerTask,
  pageTimerDueWithin,
  pumpDuePageTasks,
  pumpPageTask,
  pausePageTaskPump,
  resumePausedIntervals,
  runAfterPendingReply,
  runPageTaskOrQueue,
  timerWheelStats,
  timersScheduledCount,
  yieldToDuePageTasks,
} from "./page-tasks.ts";
import { installGlobals } from "./globals.ts";
import {
  createFramePerformance,
  markDocumentPerformanceTiming,
  type ResourceTimingSeed,
} from "./performance.ts";
import { installNativeToString, markEngineFunctions } from "./native-functions.ts";

import {
  DomHandle,
  setDimsOnlyImages,
  setDarkColorScheme,
  setTtyUaCss,
  setTtyCellGrid,
  monoAdvancePerEm,
  setPixelFreeSession,
  upgradeAuthorFontFace,
  font_families_json,
  ks_boa_force_collect,
  ks_bridge_pins,
  ks_cycle_collect,
  ks_cycle_stats,
  ks_counter_style_rule,
  ks_parse_inline_style,
  ks_parse_typed_numeric_value,
  ks_parse_typed_style_value,
  ks_parse_stylesheet_structured,
  ks_serialize_inline_style,
  ks_get_property_value,
  ks_canonicalize_page_selectors,
  ks_encoding_name,
  ks_percent_encode_after_encoding,
  ks_encode_html,
  RuleStyleDeclarationStore,
  ks_ua_stylesheet,
  set_ks_tracing,
  ks_set_emit_hook,
  ks_js_span_enter,
  ks_js_span_exit,
  ks_call_cdp,
  ks_call_cdp_in_frame,
  ks_release_frame_realm,
  ks_code_stats,
  ks_swap_alloc_stats,
  ks_swap_alloc_reset_peak_window,
} from "./wasm-glue.js";
import {
  buildDocument,
  armKsOtel,
  ksSpan,
  cancelModelContextTool,
  callModelContextTool,
  listModelContextTools,
  stopModelContextToolWatch,
  setControlValueAsUser,
  decodeHtmlBytes,
  parseUrlForNode,
  detachedWrapperStats,
  resetInlineHandlerHydration,
  setEventListenerGate,
  setInlineHandlerGate,
  ACTIVATION_EVENT_TYPES,
  activationListenerNodeIds,
} from "./dom-shim.js";
import type { BuildDocumentResult } from "./dom-shim.js";
import { ksInternals } from "./internals.ts";

import type { IsolateKillMarker } from "@kitesurf/jsrpc-types/shared";

const ISOLATE_KILL_MARKER: IsolateKillMarker = "[ks-kill]";
const nativeSetIframeImage = DomHandle.prototype.setIframeImage;
const nativeClearIframeImage = DomHandle.prototype.clearIframeImage;
// Selector text can come from a sheet the page cannot read. Hold the prototype method so a page
// that shadows the instance's copy (domDebug is reachable from page code) cannot answer for it.
const nativeMatchesInSubtreeBytes = DomHandle.prototype.matchesInSubtreeBytes;

// Bounds the pre-DCL wait for document.write'd scripts: long enough for a
// loader's dependency chain, short enough that a dead origin can't hold DCL.
const WRITTEN_SCRIPT_DRAIN_MS = 10_000;

ksInternals.jsSpanEnter = ks_js_span_enter;
ksInternals.jsSpanExit = ks_js_span_exit;

interface FragmentLookupDoc {
  getElementById?: (id: string) => unknown;
  getElementsByName?: (name: string) => ArrayLike<unknown>;
}

function queuePageTask(callback: () => void): void {
  try {
    ksGlobal.setTimeout(callback, 0);
  } catch {
    try {
      callback();
    } catch {}
  }
}

function scrollToFragment(url: string): void {
  try {
    const hashIdx = String(url || "").indexOf("#");
    if (hashIdx < 0) return;
    let frag = url.slice(hashIdx + 1);
    try {
      frag = decodeURIComponent(frag);
    } catch {}
    if (!frag) {
      setScrollOffset(state.scrollX, 0);
      return;
    }
    const doc = state.document as FragmentLookupDoc | null;
    if (!doc) return;
    const element = ((doc.getElementById && doc.getElementById(frag)) ||
      (doc.getElementsByName && doc.getElementsByName(frag)[0]) ||
      null) as { scrollIntoView?: () => void } | null;
    if (element && typeof element.scrollIntoView === "function") {
      element.scrollIntoView();
      return;
    }
    if (frag === "top") setScrollOffset(state.scrollX, 0);
  } catch (e) {
    console.error("[kitesurf] scrollToFragment failed:", e);
  }
}

let __ks_dispatchTrustedEvent: ((target: any, event: any) => boolean) | null = null;
let __ks_activateLabel: BuildDocumentResult["__ks_activateLabel"] | null = null;
let __ks_commitTextChange: BuildDocumentResult["__ks_commitTextChange"] | null = null;

let __ksRangeDrag: { el: any; changed: boolean } | null = null;

let __ksMouseDownTarget: any = null;
let __ksPointerDownCanceled = false;
let __ksCaretDragActive = false;
let __ksControlCaretAnchor: { el: any; offset: number } | null = null;
let __ksCaretDragOrigin: { x: number; y: number } | null = null;

function caretX(clientX: number, clientY: number, eventType: string): number {
  const cellWidth = Number(ksInternals.ttyCellWidth) || 0;
  if (!(cellWidth > 0)) return clientX;
  const left = Math.floor(clientX / cellWidth) * cellWidth;
  const CARET_CELL_EDGE_INSET_PX = 0.5;
  const dragOrigin = __ksCaretDragOrigin;
  if (eventType !== "mousemove" || !dragOrigin) return left + CARET_CELL_EDGE_INSET_PX;
  const forward = clientY > dragOrigin.y || (clientY === dragOrigin.y && clientX >= dragOrigin.x);
  return forward ? left + cellWidth - CARET_CELL_EDGE_INSET_PX : left + CARET_CELL_EDGE_INSET_PX;
}
let __ksOverTarget: any = null;
let lastMousePosition: { x: number; y: number } | null = null;
let __ksOverChain: any[] = [];

let __ksSpaceArmedTarget: any = null;
let __ksSuppressChar = false;

// A parser-inserted <link rel=preload as=style> fetches at parse time, and its
// onload handler is how pages swap rel to stylesheet. Start the fetch here and
// fire the event the element would get.
// https://html.spec.whatwg.org/multipage/links.html#link-type-preload
function startParserStylePreloads(): void {
  const doc = state.document;
  if (!doc) return;
  let links: ArrayLike<ShimElement>;
  try {
    links = doc.querySelectorAll('link[rel~="preload"]');
  } catch {
    return;
  }
  for (const link of Array.from(links)) {
    try {
      if ((link as any).__ksStylePreloadStarted) continue;
      if (String(link.getAttribute?.("as") ?? "").toLowerCase() !== "style") continue;
      (link as any).__ksStylePreloadStarted = true;
      const href = link.getAttribute?.("href");
      if (!href) continue;
      const url = new URL(href, doc.baseURI || state.pageUrl).toString();
      const corsMode = link.getAttribute?.("crossorigin") != null ? "cors" : "no-cors";
      // Preloads warm the cache without delaying the document load event.
      void fetchResource(-1, url, "Stylesheet", corsMode, false).then((ok) => {
        try {
          __ks_dispatchTrusted(link, new (shimEventCtor("Event"))(ok ? "load" : "error"));
        } catch {}
      });
    } catch {}
  }
}

function __ks_dispatchTrusted(target: any, event: any): boolean {
  if (__ks_dispatchTrustedEvent) {
    return __ks_dispatchTrustedEvent(target, event);
  }
  return target.dispatchEvent(event);
}

function setValueRawOnControl(element: any, value: string): void {
  let prototype = Object.getPrototypeOf(element);
  while (prototype) {
    const descriptor = Object.getOwnPropertyDescriptor(prototype, "value");
    if (descriptor && typeof descriptor.set === "function") {
      descriptor.set.call(element, value);
      return;
    }
    prototype = Object.getPrototypeOf(prototype);
  }
  element.value = value;
}

function getValueRawOnControl(el: any): string {
  let proto = Object.getPrototypeOf(el);
  while (proto) {
    const desc = Object.getOwnPropertyDescriptor(proto, "value");
    if (desc && typeof desc.get === "function") {
      const value = desc.get.call(el);
      return typeof value === "string" ? value : String(value ?? "");
    }
    proto = Object.getPrototypeOf(proto);
  }
  const value = el.value;
  return typeof value === "string" ? value : String(value ?? "");
}

function isKeyboardActivatable(element: ShimElement): boolean {
  try {
    const tagName = String(element.tagName || "").toUpperCase();
    if (tagName === "BUTTON" || tagName === "SUMMARY") return true;
    if (tagName === "A") return element.getAttribute?.("href") != null;
    if (tagName !== "INPUT") return false;
    const type = String(element.getAttribute?.("type") || "").toLowerCase();
    return (
      type === "button" ||
      type === "submit" ||
      type === "reset" ||
      type === "checkbox" ||
      type === "radio" ||
      type === "image"
    );
  } catch {
    return false;
  }
}

function moveTabFocus(reverse: boolean): void {
  const documentNode = state.document;
  if (!documentNode) return;
  const focusableElements: { element: ShimElement; tabIndex: number; domOrder: number }[] = [];
  const focusableCandidates = documentNode.querySelectorAll(
    "a[href], area[href], button, input, select, textarea, summary, [tabindex], [contenteditable]",
  );
  for (const element of Array.from(focusableCandidates)) {
    const tagName = element.tagName;
    const isFormControl =
      tagName === "BUTTON" || tagName === "INPUT" || tagName === "SELECT" || tagName === "TEXTAREA";
    if (
      isFormControl &&
      (element.hasAttribute?.("disabled") || element.closest?.("fieldset[disabled]"))
    )
      continue;
    if (tagName === "INPUT" && element.type === "hidden") continue;
    if (element.closest?.("[inert]")) continue;

    const rawTabIndex = element.getAttribute?.("tabindex") ?? null;
    const editable = element.getAttribute?.("contenteditable") ?? null;
    const naturallyFocusable =
      isFormControl ||
      tagName === "SUMMARY" ||
      ((tagName === "A" || tagName === "AREA") && element.hasAttribute?.("href")) ||
      (editable !== null && editable.toLowerCase() !== "false");
    const parsedTabIndex =
      rawTabIndex !== null && /^[+-]?\d+$/.test(rawTabIndex.trim())
        ? Number(rawTabIndex.trim())
        : NaN;
    if (!naturallyFocusable && !Number.isFinite(parsedTabIndex)) continue;
    const tabIndex = Number.isFinite(parsedTabIndex) ? parsedTabIndex : 0;
    if (tabIndex < 0) continue;
    if (!element.getClientRects?.()?.length) continue;
    const visibility = state.window?.getComputedStyle?.(element).getPropertyValue("visibility");
    if (visibility === "hidden" || visibility === "collapse") continue;
    focusableElements.push({ element, tabIndex, domOrder: focusableElements.length });
  }
  if (!focusableElements.length) return;
  focusableElements.sort((first, second) => {
    if (first.tabIndex === 0) {
      return second.tabIndex === 0 ? first.domOrder - second.domOrder : 1;
    }
    if (second.tabIndex === 0) return -1;
    return first.tabIndex - second.tabIndex || first.domOrder - second.domOrder;
  });
  const activeElement = state.getActiveElement();
  const currentIndex = focusableElements.findIndex(({ element }) => element === activeElement);
  const nextIndex =
    currentIndex < 0
      ? reverse
        ? focusableElements.length - 1
        : 0
      : (currentIndex + (reverse ? focusableElements.length - 1 : 1)) % focusableElements.length;
  const nextElement = focusableElements[nextIndex].element;
  nextElement.focus?.();
  if (state.getActiveElement() === nextElement) {
    nextElement.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }
}

interface KeyScrollInit {
  altKey?: boolean;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  ttyKeyboard?: boolean;
}

const MAX_SCROLLABLE_ANCESTOR_DEPTH = 32;
const DEFAULT_KEY_SCROLL_STEP_PX = 40;

function scrollForKey(key: string, init: KeyScrollInit | undefined): void {
  if (!state.document || init?.altKey || init?.metaKey) return;
  const focused = state.getActiveElement();
  for (
    let element: ShimElement | null | undefined = focused, depth = 0;
    element && depth < MAX_SCROLLABLE_ANCESTOR_DEPTH;
    element = element.parentElement, depth++
  ) {
    if (
      element.tagName === "INPUT" ||
      element.tagName === "TEXTAREA" ||
      element.tagName === "SELECT"
    )
      return;
    const editable = element.getAttribute?.("contenteditable");
    if (editable !== null && editable !== undefined) {
      if (editable.toLowerCase() !== "false") return;
      break;
    }
  }

  const ttyKeyboard = init?.ttyKeyboard === true;
  const cellHeight = Number(ksInternals.ttyCellHeight) || 0;
  const cellWidth = Number(ksInternals.ttyCellWidth) || 0;
  const lineHeight = cellHeight || DEFAULT_KEY_SCROLL_STEP_PX;
  const lineWidth = cellWidth || DEFAULT_KEY_SCROLL_STEP_PX;
  const pageHeight = Math.max(lineHeight, state.paintViewportH - lineHeight);
  let scrollDeltaX = 0;
  let scrollDeltaY = 0;
  if (init?.ctrlKey) {
    if (!ttyKeyboard) return;
    const halfPage = Math.max(
      lineHeight,
      Math.floor(state.paintViewportH / (2 * lineHeight)) * lineHeight,
    );
    if (key === "f") scrollDeltaY = pageHeight;
    else if (key === "b") scrollDeltaY = -pageHeight;
    else if (key === "d") scrollDeltaY = halfPage;
    else if (key === "u") scrollDeltaY = -halfPage;
  } else {
    const isSpace = key === " " || key === "Spacebar";
    if (isSpace && (focused?.tagName === "BUTTON" || focused?.tagName === "SUMMARY")) return;
    if (key === "ArrowDown" || (ttyKeyboard && !init?.shiftKey && key === "j")) {
      scrollDeltaY = lineHeight;
    } else if (key === "ArrowUp" || (ttyKeyboard && !init?.shiftKey && key === "k")) {
      scrollDeltaY = -lineHeight;
    } else if (key === "ArrowRight" || (ttyKeyboard && !init?.shiftKey && key === "l")) {
      scrollDeltaX = lineWidth;
    } else if (key === "ArrowLeft" || (ttyKeyboard && !init?.shiftKey && key === "h")) {
      scrollDeltaX = -lineWidth;
    } else if (key === "PageDown" || (isSpace && !init?.shiftKey)) {
      scrollDeltaY = pageHeight;
    } else if (key === "PageUp" || (isSpace && init?.shiftKey)) {
      scrollDeltaY = -pageHeight;
    }
  }
  if (!scrollDeltaX && !scrollDeltaY) return;
  const scrollTarget = focused || state.document.body;
  const scrollByWheel: unknown = ksInternals.scrollByWheel;
  if (typeof scrollByWheel === "function" && typeof scrollTarget?._id === "number") {
    try {
      if (scrollByWheel(scrollTarget._id, scrollDeltaX, scrollDeltaY)) return;
    } catch (error) {
      console.warn("[kitesurf-tty] scrollByWheel failed:", String(error));
    }
  }
  scrollBy(scrollDeltaX, scrollDeltaY);
}

const MAX_ANCESTOR_CHAIN_NODES = 512;

function __ksAncestorChain(node: any): any[] {
  const chain: any[] = [];
  let currentNode = node;
  for (let depth = 0; currentNode && depth < MAX_ANCESTOR_CHAIN_NODES; depth++) {
    chain.push(currentNode);
    let next: any = null;
    try {
      next = currentNode.parentNode || null;
    } catch {
      next = null;
    }
    if (next === currentNode) break;
    currentNode = next;
  }
  return chain;
}

function __ksCommonAncestor(firstNode: any, secondNode: any): any {
  if (!firstNode || !secondNode) return null;
  if (firstNode === secondNode) return firstNode;
  const secondAncestorChain = __ksAncestorChain(secondNode);
  for (const node of __ksAncestorChain(firstNode)) {
    if (secondAncestorChain.indexOf(node) !== -1) return node;
  }
  return null;
}

function __ksIsConnected(node: any): boolean {
  try {
    return node != null && node.isConnected === true;
  } catch {
    return false;
  }
}

function __ksFirstConnected(chain: any[]): any {
  for (const candidate of chain) {
    if (__ksIsConnected(candidate)) return candidate;
  }
  return null;
}

function __ksSetOverTarget(node: any, chain?: any[]): void {
  __ksOverTarget = node;
  __ksOverChain = node ? chain || __ksAncestorChain(node) : [];
}

function takePendingSubmitNav() {
  const internalState = getInternalState();
  internalState.dispatchingUserEvent = false;
  const nav = internalState.pendingSubmitNav;
  internalState.pendingSubmitNav = null;
  return nav;
}

function __ksFireBoundaryEvent(
  node: any,
  type: string,
  related: any,
  bubbles: boolean,
  init: any,
): void {
  const pointer = type.startsWith("pointer");
  const EventConstructor = pointer ? ksEventCtors.PointerEvent : ksEventCtors.MouseEvent;
  if (typeof EventConstructor !== "function" || !node) return;
  try {
    __ks_dispatchTrusted(
      node,
      new EventConstructor(type, {
        ...init,
        ...(pointer ? { pointerId: 1, pointerType: "mouse", isPrimary: true } : {}),
        bubbles,
        cancelable: bubbles,
        composed: bubbles,
        button: 0,
        detail: 0,
        relatedTarget: related || null,
      }),
    );
  } catch {}
}

function __ksDispatchBoundaryEvents(from: any, to: any, init: any): void {
  const common = __ksCommonAncestor(from, to);
  const fire = (node: any, type: string, related: any, bubbles: boolean) =>
    __ksFireBoundaryEvent(node, type, related, bubbles, init);
  const isElement = (node: any) => {
    try {
      return node && node.nodeType === 1;
    } catch {
      return false;
    }
  };
  for (const kind of ["pointer", "mouse"]) {
    if (from) {
      fire(from, `${kind}out`, to, true);
      for (const node of __ksAncestorChain(from)) {
        if (node === common) break;
        if (isElement(node)) fire(node, `${kind}leave`, to, false);
      }
    }
    if (to) {
      fire(to, `${kind}over`, from, true);
      const entered: any[] = [];
      for (const node of __ksAncestorChain(to)) {
        if (node === common) break;
        if (isElement(node)) entered.push(node);
      }
      for (let i = entered.length - 1; i >= 0; i--) {
        fire(entered[i], `${kind}enter`, from, false);
      }
    }
  }
}

function __wireContentWindowPostMessage(contentWindow: any, iframeElement: any) {
  contentWindow.postMessage = function (...args: any[]) {
    if (args.length === 0) {
      throw new TypeError(
        "Failed to execute 'postMessage' on 'Window': 1 argument required, but only 0 present.",
      );
    }
    const message = args[0];
    let targetOrigin: any = args[1];
    let rawTransfer: any = args.length >= 3 ? args[2] : undefined;
    if (
      args.length < 3 &&
      targetOrigin !== undefined &&
      (targetOrigin === null || typeof targetOrigin === "object")
    ) {
      rawTransfer = targetOrigin === null ? undefined : targetOrigin.transfer;
      targetOrigin = targetOrigin === null ? undefined : targetOrigin.targetOrigin;
    }
    const transfer: any[] = [];
    if (rawTransfer !== undefined) {
      if (
        rawTransfer === null ||
        typeof rawTransfer !== "object" ||
        typeof rawTransfer[Symbol.iterator] !== "function"
      ) {
        throw new TypeError(
          "Failed to execute 'postMessage' on 'Window': The provided value cannot be converted to a sequence.",
        );
      }
      for (const transferable of rawTransfer) {
        if (
          transferable === null ||
          (typeof transferable !== "object" && typeof transferable !== "function")
        ) {
          throw new TypeError(
            "Failed to execute 'postMessage' on 'Window': Transferable entry is not an object.",
          );
        }
        transfer.push(transferable);
      }
    }
    const parsedTarget = framePostMessageTarget(targetOrigin);
    // A targetOrigin that names a different window is dropped before the message is
    // serialized, so an uncloneable value still does not throw.
    const targetWindowOrigin = frameFacadeOrigin(iframeElement);
    if (
      parsedTarget.comparison !== "*" &&
      targetWindowOrigin !== "" &&
      parsedTarget.comparison !== targetWindowOrigin
    ) {
      return;
    }
    let dataJson: string;
    try {
      dataJson = JSON.stringify(message === undefined ? null : message) ?? "null";
    } catch {
      const DOMExceptionConstructor: any = ksGlobal.DOMException;
      throw DOMExceptionConstructor
        ? new DOMExceptionConstructor("The object could not be cloned.", "DataCloneError")
        : new Error("DataCloneError: the object could not be cloned.");
    }
    const MessagePortConstructor: any = ksGlobal.MessagePort;
    const dataCloneError = (message: string) => {
      const DOMExceptionConstructor: any = ksGlobal.DOMException;
      return typeof DOMExceptionConstructor === "function"
        ? new DOMExceptionConstructor(message, "DataCloneError")
        : Object.assign(new Error(message), { name: "DataCloneError" });
    };
    const seen = new Set();
    for (const transferable of transfer) {
      if (seen.has(transferable)) {
        throw dataCloneError("Duplicate transferable in transfer list.");
      }
      seen.add(transferable);
      if (
        typeof MessagePortConstructor === "function" &&
        transferable instanceof MessagePortConstructor
      ) {
        if (transferable._closed || transferable._detached) {
          throw dataCloneError("MessagePort is already detached.");
        }
      } else if (transferable instanceof ArrayBuffer) {
        if (transferable.detached === true) {
          throw dataCloneError("ArrayBuffer is already detached.");
        }
      } else {
        throw dataCloneError("Value is not transferable.");
      }
    }
    for (const transferable of transfer) {
      if (
        typeof MessagePortConstructor === "function" &&
        transferable instanceof MessagePortConstructor
      ) {
        if (typeof transferable.__ksTransfer === "function") transferable.__ksTransfer();
      } else if (typeof transferable.transfer === "function") {
        transferable.transfer();
      }
    }
    sendUpstreamEvent({
      event: "kitesurf.postMessage",
      params: {
        toFrameOwnerId: typeof iframeElement?._id === "number" ? iframeElement._id : -1,
        dataJson,
        targetOrigin: parsedTarget.wire,
      },
    });
  };
}

// https://html.spec.whatwg.org/multipage/web-messaging.html#dom-window-postmessage-options
function framePostMessageSyntaxError(text: string): Error {
  const message = `Failed to execute 'postMessage' on 'Window': Invalid target origin '${text}'.`;
  const DOMExceptionConstructor: unknown = ksGlobal.DOMException;
  if (typeof DOMExceptionConstructor === "function") {
    try {
      return new (DOMExceptionConstructor as new (text: string, name: string) => Error)(
        message,
        "SyntaxError",
      );
    } catch {}
  }
  const error = new Error(message);
  error.name = "SyntaxError";
  return error;
}

// "/" is this realm's own origin. An opaque document serializes it as "null".
function framePostMessageCallerOrigin(): string {
  return state.documentOrigin || "null";
}

type FramePostMessageTarget = { wire: string; comparison: string };

// Validates the targetOrigin argument. `wire` is what the upstream route sees; `comparison`
// is the serialized origin to compare against the target window, with "/" already resolved.
function framePostMessageTarget(value: unknown): FramePostMessageTarget {
  if (value === undefined) return { wire: "/", comparison: framePostMessageCallerOrigin() };
  const text = String(value);
  if (text === "*") return { wire: "*", comparison: "*" };
  if (text === "/") return { wire: "/", comparison: framePostMessageCallerOrigin() };
  let parsed: URL;
  try {
    parsed = new URL(text);
  } catch {
    throw framePostMessageSyntaxError(text);
  }
  // A URL with an opaque origin (javascript:, data:, about:) cannot name a window, so HTML
  // rejects it instead of delivering nowhere.
  if (parsed.origin === "" || parsed.origin === "null") {
    throw framePostMessageSyntaxError(text);
  }
  return { wire: parsed.origin, comparison: parsed.origin };
}

function iframeFacadeUrl(iframeEl: any): string {
  try {
    const location = iframeEl?.__ks_iframeContentWindow?.location;
    return location ? String(location) : "";
  } catch {
    return "";
  }
}

// The committed origin of the child this facade posts to, or "" when it is opaque or not
// yet navigated. Only a tuple origin can prove a mismatch worth dropping.
function frameFacadeOrigin(iframeEl: unknown): string {
  const url = iframeFacadeUrl(iframeEl);
  if (!url) return "";
  try {
    const origin = new URL(url).origin;
    if (origin !== "null") return origin;
  } catch {
    return "";
  }
  // about:blank, about:srcdoc and javascript: documents inherit the embedder's origin.
  if (/^about:(blank|srcdoc)([?#]|$)/i.test(url) || /^javascript:/i.test(url)) {
    return framePostMessageCallerOrigin();
  }
  return "";
}

const FACADE_LOCATION_PARTS = [
  "protocol",
  "host",
  "hostname",
  "port",
  "pathname",
  "search",
  "hash",
] as const;

interface FacadeLocation {
  href: string;
  readonly origin: string;
  toString(): string;
  assign(value: unknown): void;
  replace(value: unknown): void;
  reload(): void;
}

const iframeFacadeLocations = new WeakMap<object, FacadeLocation>();

function isObjectRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function errorMessage(error: unknown): string {
  return String(Reflect.get(Object(error), "message") || error);
}

function errorMessageOrValue(error: unknown): string {
  return String(Reflect.get(Object(error), "message") ?? error);
}

function classicBucketErrorDetail(error: unknown): string {
  const errorObject = Object(error);
  const message: unknown = Reflect.get(errorObject, "message");
  if (!error || !message) return String(error);
  const name: unknown = Reflect.get(errorObject, "name");
  const stack: unknown = Reflect.get(errorObject, "stack");
  return String(name) + ": " + String(message) + (stack ? "\n" + String(stack) : "");
}

function locationInputString(value: unknown): string {
  if (typeof value === "symbol") {
    throw new TypeError("Cannot convert a Symbol value to a string");
  }
  return String(value);
}

function warnIframeFailure(error: unknown, context: Record<string, unknown>): void {
  try {
    console.warn("[kitesurf-iframe] operation failed", {
      ...context,
      error: error instanceof Error ? error.message : String(error),
    });
  } catch {}
}

function __makeFacadeLocation(iframeEl: object, url: string, contentWindow: object) {
  let current = url;
  const loc: FacadeLocation = {
    get href() {
      return current;
    },
    set href(v: string) {
      const href = locationInputString(v);
      let resolved = "";
      try {
        resolved = new URL(href, state.document?.baseURI || state.pageUrl || undefined).toString();
      } catch {
        const error = new DOMException("Invalid URL", "SyntaxError");
        const frameWindow: unknown = Reflect.get(iframeEl, "__ks_iframeContentWindow", iframeEl);
        const FrameDOMException: unknown =
          Reflect.get(contentWindow, "DOMException", contentWindow) ??
          (isObjectRecord(frameWindow)
            ? Reflect.get(frameWindow, "DOMException", frameWindow)
            : undefined);
        if (typeof FrameDOMException === "function") {
          Object.defineProperty(error, "constructor", { value: FrameDOMException });
        }
        throw error;
      }
      current = resolved;
      try {
        handleIframeSrcChange(iframeEl, resolved);
      } catch (error) {
        warnIframeFailure(error, { operation: "navigate location", url: resolved });
      }
    },
    get origin() {
      try {
        return new URL(current).origin;
      } catch (error) {
        warnIframeFailure(error, { operation: "read location origin", url: current });
        return "null";
      }
    },
    toString() {
      return current;
    },
    assign(v: unknown) {
      loc.href = locationInputString(v);
    },
    replace(v: unknown) {
      loc.href = locationInputString(v);
    },
    reload() {
      loc.href = current;
    },
  };
  for (const part of FACADE_LOCATION_PARTS) {
    Object.defineProperty(loc, part, {
      enumerable: true,
      get() {
        try {
          return new URL(current)[part];
        } catch (error) {
          warnIframeFailure(error, {
            operation: "read location component",
            part,
            url: current,
          });
          return "";
        }
      },
      set(v: unknown) {
        try {
          const next = new URL(current);
          next[part] = String(v);
          loc.href = next.toString();
        } catch (error) {
          warnIframeFailure(error, {
            operation: "write location component",
            part,
            url: current,
          });
        }
      },
    });
  }
  return loc;
}

function setIframeFacadeLocation(contentWindow: object, iframeEl: object, url: string): void {
  const location = __makeFacadeLocation(iframeEl, url, contentWindow);
  if (iframeFacadeLocations.has(contentWindow)) {
    iframeFacadeLocations.set(contentWindow, location);
    return;
  }
  iframeFacadeLocations.set(contentWindow, location);
  Object.defineProperty(contentWindow, "location", {
    enumerable: true,
    configurable: false,
    get() {
      return iframeFacadeLocations.get(contentWindow);
    },
    set(value: unknown) {
      const current = iframeFacadeLocations.get(contentWindow);
      if (current) current.href = locationInputString(value);
    },
  });
}

function __makeCrossOriginContentWindow(iframeElement: any, url: string) {
  const win = ksGlobal.window ?? globalThis;
  const contentWindow: any = {
    document: null,
    parent: win,
    top: win,
    frames: [],
    name: (() => {
      try {
        return String(iframeElement.getAttribute?.("name") ?? "");
      } catch {
        return "";
      }
    })(),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  setIframeFacadeLocation(contentWindow, iframeElement, url);
  contentWindow.self = contentWindow;
  contentWindow.window = contentWindow;
  __wireContentWindowPostMessage(contentWindow, iframeElement);
  return contentWindow;
}

// A same-origin frame's window exposes its realm's standard globals and DOM
// element constructors (such as HTMLScriptElement, whose prototype pages read).
// https://html.spec.whatwg.org/multipage/window-object.html#the-window-object
function __decorateContentWindow(contentWindow: any) {
  const pageGlobal: any = globalThis;
  const names = [
    "Error",
    "TypeError",
    "RangeError",
    "SyntaxError",
    "ReferenceError",
    "URIError",
    "EvalError",
    "Array",
    "Object",
    "String",
    "Number",
    "Boolean",
    "Symbol",
    "Promise",
    "Function",
    "Date",
    "RegExp",
    "Map",
    "Set",
    "WeakMap",
    "WeakSet",
    "JSON",
    "Math",
    "Node",
    "Element",
    "HTMLElement",
    "SVGElement",
    "Text",
    "Comment",
    "CharacterData",
    "ShadowRoot",
    "Document",
    "DocumentFragment",
    "DocumentType",
    "Attr",
    "NamedNodeMap",
    "DOMTokenList",
    "CSSStyleDeclaration",
    "NodeFilter",
    "TreeWalker",
    "Event",
    "MessageEvent",
    "CustomEvent",
    "DOMException",
    "MessageChannel",
    "MessagePort",
    "BroadcastChannel",
    "NodeList",
    "HTMLCollection",
    "DOMParser",
    "Range",
    "StaticRange",
    "MutationObserver",
    "ResizeObserver",
    "IntersectionObserver",
    "XPathResult",
    "CSS",
    "getComputedStyle",
    "matchMedia",
    "requestAnimationFrame",
    "cancelAnimationFrame",
    "setTimeout",
    "clearTimeout",
    "setInterval",
    "clearInterval",
    "queueMicrotask",
    "console",
    "performance",
    "navigator",
    "fetch",
    "atob",
    "btoa",
    "crypto",
    "structuredClone",
    "TextEncoder",
    "TextDecoder",
    "URL",
    "URLSearchParams",
    "Blob",
    "FormData",
    "Headers",
    "Request",
    "Response",
    "AbortController",
    "AbortSignal",
  ];
  for (const globalName of names) {
    if (contentWindow[globalName] === undefined && pageGlobal[globalName] !== undefined) {
      contentWindow[globalName] = pageGlobal[globalName];
    }
  }
  for (const globalName of elementInterfaceNames(pageGlobal)) {
    if (contentWindow[globalName] === undefined && pageGlobal[globalName] !== undefined) {
      contentWindow[globalName] = pageGlobal[globalName];
    }
  }
  // A child document has its own time origin, so it cannot share the parent's performance.
  try {
    const framePerformance = createFramePerformance();
    if (framePerformance) {
      Object.defineProperty(contentWindow, "performance", {
        value: framePerformance,
        writable: true,
        configurable: true,
        enumerable: false,
      });
    }
  } catch {}
  __installFrameBroadcastChannel(contentWindow as Record<string, unknown>);
}

// A same-origin child shares this realm's BroadcastChannel registry, which the shim
// keys by document origin and name, so same-name channels hear each other. An opaque
// child never reaches this decorator: its facade is cross-origin and exposes no
// constructor, which keeps its channels isolated from the embedder's.
function __installFrameBroadcastChannel(contentWindow: Record<string, unknown>): void {
  const ownerIframe: unknown = Reflect.get(contentWindow, "frameElement");
  const stampOwner = (channel: unknown): void => {
    if (!isObjectRecord(channel)) return;
    try {
      Object.defineProperty(channel, "__ksOwnerIframe", {
        value: ownerIframe,
        configurable: true,
        writable: true,
      });
    } catch {}
  };
  const BroadcastChannelConstructor: unknown = Reflect.get(ksGlobal, "BroadcastChannel");
  if (typeof BroadcastChannelConstructor === "function") {
    const Base = BroadcastChannelConstructor as new (...args: unknown[]) => object;
    const FrameBroadcastChannel = class extends Base {
      constructor(...args: unknown[]) {
        super(...args);
        stampOwner(this);
      }
    };
    try {
      Object.defineProperty(FrameBroadcastChannel, "name", {
        value: "BroadcastChannel",
        configurable: true,
      });
      Object.defineProperty(FrameBroadcastChannel, "length", {
        value: 1,
        configurable: true,
      });
    } catch {}
    contentWindow.BroadcastChannel = FrameBroadcastChannel;
  }
  const MessageChannelConstructor: unknown = Reflect.get(ksGlobal, "MessageChannel");
  if (typeof MessageChannelConstructor === "function") {
    const Base = MessageChannelConstructor as new (...args: unknown[]) => object;
    const FrameMessageChannel = class extends Base {
      constructor(...args: unknown[]) {
        super(...args);
        stampOwner(Reflect.get(this, "port1"));
        stampOwner(Reflect.get(this, "port2"));
      }
    };
    try {
      Object.defineProperty(FrameMessageChannel, "name", {
        value: "MessageChannel",
        configurable: true,
      });
      Object.defineProperty(FrameMessageChannel, "length", {
        value: 0,
        configurable: true,
      });
    } catch {}
    contentWindow.MessageChannel = FrameMessageChannel;
  }
}

const iframeElementsByFrameId = new Map<string, unknown>();

let cachedElementInterfaceNames: string[] | null = null;

function elementInterfaceNames(pageGlobal: Record<string, unknown>): string[] {
  if (cachedElementInterfaceNames) return cachedElementInterfaceNames;
  const matched: string[] = [];
  for (const globalName of Object.getOwnPropertyNames(pageGlobal)) {
    if (!/^(HTML|SVG|MathML).*Element$/.test(globalName)) continue;
    const value = Object.getOwnPropertyDescriptor(pageGlobal, globalName)?.value;
    if (typeof value === "function" && value.prototype !== undefined) {
      matched.push(globalName);
    }
  }
  cachedElementInterfaceNames = matched;
  return matched;
}

function registerSameOriginIframe(frameId: unknown, iframeElement: unknown): void {
  if (typeof frameId !== "string" || frameId.length === 0) return;
  iframeElementsByFrameId.set(frameId, iframeElement);
  try {
    ks_release_frame_realm(frameId);
  } catch {}
}

function unregisterIframe(frameId: unknown): void {
  if (typeof frameId !== "string" || frameId.length === 0) return;
  iframeElementsByFrameId.delete(frameId);
  try {
    ks_release_frame_realm(frameId);
  } catch {}
}

function lookupFrameWindow(frameId: string): unknown {
  const iframeElement = iframeElementsByFrameId.get(frameId) as {
    __ks_iframeContentDocument?: unknown;
    __ks_iframeContentWindow?: unknown;
  } | null;
  if (!iframeElement?.__ks_iframeContentDocument || !iframeElement.__ks_iframeContentWindow) {
    return null;
  }
  return iframeElement.__ks_iframeContentWindow;
}

function preinstallStaticIframes() {
  const document = ksGlobal.document;
  if (!document || typeof document.querySelectorAll !== "function") return;
  const DOMParserConstructor = ksGlobal.DOMParser;
  if (!DOMParserConstructor) return;
  let iframeElements: any;
  try {
    iframeElements = document.querySelectorAll("iframe");
  } catch {
    return;
  }
  const win = ksGlobal.window ?? globalThis;
  for (const iframeElement of iframeElements as any) {
    if (!iframeElement) continue;
    if ((iframeElement as any).__ks_iframeContentWindow) continue;
    let src = "";
    try {
      src = String(iframeElement.getAttribute?.("src") ?? "");
    } catch {}
    let resolvedUrl = "about:blank";
    if (src && src !== "about:blank") {
      try {
        resolvedUrl = parseUrlForNode(iframeElement, src, state.pageUrl || undefined).toString();
      } catch {
        resolvedUrl = "about:blank";
      }
    }
    if (facadeMustBeCrossOrigin(childSandbox(readSandboxAttribute(iframeElement)), resolvedUrl)) {
      installCrossOriginFacade(iframeElement, resolvedUrl);
      continue;
    }
    installPlaceholderContentDocument(iframeElement, resolvedUrl, win, DOMParserConstructor);
  }
}

function mintDynamicFrameId(): string {
  const DYNAMIC_FRAME_ID_RADIX = 16;
  const DYNAMIC_FRAME_ID_HEX_DIGITS = 32;
  let out = "";
  for (let i = 0; i < DYNAMIC_FRAME_ID_HEX_DIGITS; i++) {
    out += Math.floor(Math.random() * DYNAMIC_FRAME_ID_RADIX).toString(DYNAMIC_FRAME_ID_RADIX);
  }
  return out;
}

const pendingDocumentLoads = new WeakMap<object, object>();
const SRCDOC_URL = "about:srcdoc";

function isAboutBlankUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "about:" && u.pathname === "blank";
  } catch {
    return false;
  }
}

function readSrcdoc(iframeEl: unknown): string | null {
  if (!isObjectRecord(iframeEl)) return null;
  const getAttribute = iframeEl.getAttribute;
  if (typeof getAttribute !== "function") return null;
  const value: unknown = Reflect.apply(getAttribute, iframeEl, ["srcdoc"]);
  return typeof value === "string" ? value : null;
}

// Snapshot of the owner's sandbox attribute at a navigation start. Null means no attribute.
function readSandboxAttribute(iframeEl: unknown): string | null {
  if (!isObjectRecord(iframeEl)) return null;
  const getAttribute = iframeEl.getAttribute;
  if (typeof getAttribute !== "function") return null;
  const value: unknown = Reflect.apply(getAttribute, iframeEl, ["sandbox"]);
  return typeof value === "string" ? value : null;
}

// The child's active restrictions: its own attribute intersected with this document's.
function childSandbox(sandboxAttribute: string | null): SandboxRestrictions {
  return intersectSandbox(state.sandbox, parseSandboxAttribute(sandboxAttribute));
}

function sandboxIsOpaque(sandbox: SandboxRestrictions): boolean {
  return !sandbox.sameOrigin;
}

// The committed origin of this document. It is the self-origin of any policy this document
// inherits and the nearest ancestor of a child it creates.
function currentDocumentCommittedOrigin(): CommittedOrigin {
  if (!state.sandbox.sameOrigin) return { kind: "opaque", id: state.opaqueOriginId };
  try {
    const origin = new URL(state.documentUrl || state.pageUrl).origin;
    if (origin === "null" || origin === "") return { kind: "opaque", id: state.opaqueOriginId };
    return { kind: "tuple", origin };
  } catch {
    return { kind: "opaque", id: state.opaqueOriginId };
  }
}

function currentChildAncestorOrigins(): CommittedOrigin[] {
  return [currentDocumentCommittedOrigin(), ...state.ancestorOrigins];
}

// A child whose origin is opaque, or whose URL is not this document's origin, has no same-origin
// document to expose. srcdoc and about:blank inherit this document's origin.
function facadeMustBeCrossOrigin(sandbox: SandboxRestrictions, url: string): boolean {
  if (sandboxIsOpaque(sandbox)) return true;
  if (isAboutBlankUrl(url) || url === SRCDOC_URL) return false;
  let origin = "";
  try {
    origin = new URL(url).origin;
  } catch {
    return false;
  }
  let page = "";
  try {
    page = new URL(state.pageUrl).origin;
  } catch {}
  return !!(page && origin && page !== origin);
}

// Installs the cross-origin facade on an iframe: no document, only postMessage forwarding.
function installCrossOriginFacade(iframeEl: any, url: string): Record<string, unknown> {
  unregisterIframe(iframeEl?.__ks_iframeFrameId);
  const contentWindow =
    iframeEl.__ks_iframeContentWindow ?? __makeCrossOriginContentWindow(iframeEl, url);
  try {
    contentWindow.document = null;
  } catch {}
  setIframeFacadeLocation(contentWindow, iframeEl, url);
  iframeEl.__ks_iframeContentDocument = null;
  iframeEl.__ks_iframeContentWindow = contentWindow;
  return contentWindow;
}

// A facade document is parsed in this realm, so an inline handler attribute would compile against
// the embedder's privileges. A child whose sandbox omits allow-scripts must not carry one.
function stripInlineHandlers(doc: any): void {
  let nodes: any[];
  try {
    nodes = Array.from(doc.querySelectorAll?.("*") ?? []);
  } catch {
    return;
  }
  for (const element of nodes) {
    const names: string[] = [];
    try {
      for (const attr of element?.attributes ?? []) {
        const name = String((attr as { name?: unknown })?.name ?? "");
        if (/^on/i.test(name)) names.push(name);
      }
    } catch {
      continue;
    }
    for (const name of names) {
      try {
        element.removeAttribute(name);
      } catch {}
    }
  }
}

function queueSrcdocLoad(
  iframeEl: object,
  srcdoc: string,
  win: unknown,
  DOMParserConstructor: unknown,
  sandbox: string | null,
): void {
  const pendingLoad = {};
  pendingDocumentLoads.set(iframeEl, pendingLoad);
  Promise.resolve().then(() => {
    if (pendingDocumentLoads.get(iframeEl) !== pendingLoad) return;
    pendingDocumentLoads.delete(iframeEl);
    void loadDynamicIframe(
      iframeEl,
      SRCDOC_URL,
      win,
      DOMParserConstructor,
      srcdoc,
      undefined,
      sandbox,
    );
  });
}

function handleDynamicIframeInsert(iframeEl: any) {
  if (!iframeEl) return;
  if (iframeEl.__ks_iframeContentWindow) {
    handleIframeSrcChange(iframeEl);
    return;
  }
  const win = ksGlobal.window ?? globalThis;
  const DOMParserConstructor = ksGlobal.DOMParser;
  if (!DOMParserConstructor) return;
  const srcdoc = readSrcdoc(iframeEl);
  // Read the attribute once: the snapshot drives both the restrictions and the reported value.
  const sandboxAttr = readSandboxAttribute(iframeEl);
  const sandbox = childSandbox(sandboxAttr);
  // The Rust DOM paints srcdoc natively; an opaque child must not expose the parsed facade.
  const srcdocIsOpaque = srcdoc !== null && sandboxIsOpaque(sandbox);
  let src = "";
  try {
    src = String(iframeEl.getAttribute?.("src") ?? "");
  } catch {}
  let resolvedUrl = "about:blank";
  if (srcdoc !== null) {
    resolvedUrl = SRCDOC_URL;
  } else if (src && src !== "about:blank") {
    try {
      resolvedUrl = parseUrlForNode(iframeEl, src, state.pageUrl || undefined).toString();
    } catch {
      resolvedUrl = "about:blank";
    }
  }
  if (facadeMustBeCrossOrigin(sandbox, resolvedUrl)) {
    // An opaque or cross-origin child has no same-origin facade for this document to expose.
    installCrossOriginFacade(iframeEl, resolvedUrl);
  } else {
    installPlaceholderContentDocument(
      iframeEl,
      resolvedUrl,
      win,
      DOMParserConstructor,
      "about:blank",
    );
  }

  const frameId = mintDynamicFrameId();
  (iframeEl as any).__ks_iframeFrameId = frameId;
  if (!facadeMustBeCrossOrigin(sandbox, resolvedUrl)) {
    registerSameOriginIframe(frameId, iframeEl);
  }
  const ownerBackendNodeId = (iframeEl as any)._id ?? -1;
  let name = "";
  let id = "";
  try {
    name = String(iframeEl.getAttribute?.("name") ?? "");
    id = String(iframeEl.getAttribute?.("id") ?? "");
  } catch {}
  sendUpstreamEvent({
    event: "kitesurf.frameAttached",
    params: {
      frameId,
      ownerBackendNodeId,
      url: resolvedUrl,
      name,
      id,
      sandbox: sandboxAttr,
    },
  });

  if (srcdoc !== null) {
    if (srcdocIsOpaque) {
      // No child execution context: keep the facade cross-origin and let the native iframe paint.
      Promise.resolve().then(() => {
        emitFrameLifecycle(frameId, SRCDOC_URL, sandboxAttr);
        fireIframeLoad(iframeEl);
      });
      return;
    }
    queueSrcdocLoad(iframeEl, srcdoc, win, DOMParserConstructor, sandboxAttr);
    return;
  }
  if (isAboutBlankUrl(resolvedUrl) || !src) {
    emitFrameLifecycle(frameId, "about:blank", sandboxAttr);
    fireIframeLoad(iframeEl);
    return;
  }
  if (facadeMustBeCrossOrigin(sandbox, resolvedUrl)) {
    Promise.resolve().then(() => {
      installCrossOriginFacade(iframeEl, resolvedUrl);
      emitFrameLifecycle(frameId, resolvedUrl, sandboxAttr);
      fireIframeLoad(iframeEl);
    });
    return;
  }
  loadDynamicIframe(
    iframeEl,
    resolvedUrl,
    win,
    DOMParserConstructor,
    undefined,
    undefined,
    sandboxAttr,
  );
}

function handleIframeSrcChange(iframeEl: any, urlOverride?: string, post?: IframePost) {
  if (!iframeEl) return;
  if (!iframeEl.__ks_iframeContentWindow) return;
  pendingDocumentLoads.delete(iframeEl);
  const win = ksGlobal.window ?? globalThis;
  const DOMParserConstructor = ksGlobal.DOMParser;
  if (!DOMParserConstructor) return;
  const isLocationNavigation = typeof urlOverride === "string" && urlOverride.length > 0;
  const srcdoc = isLocationNavigation ? null : readSrcdoc(iframeEl);
  // Snapshot the owner attribute now: a later attribute change applies only to the next
  // navigation.
  const sandboxAttr = readSandboxAttribute(iframeEl);
  const sandbox = childSandbox(sandboxAttr);
  if (srcdoc !== null) {
    if (sandboxIsOpaque(sandbox)) {
      // No child execution context: keep the facade cross-origin and let the native iframe paint.
      const frameId = (iframeEl as any).__ks_iframeFrameId;
      installCrossOriginFacade(iframeEl, SRCDOC_URL);
      Promise.resolve().then(() => {
        emitFrameLifecycle(frameId, SRCDOC_URL, sandboxAttr);
        fireIframeLoad(iframeEl);
      });
      return;
    }
    queueSrcdocLoad(iframeEl, srcdoc, win, DOMParserConstructor, sandboxAttr);
    return;
  }
  let src = "";
  let resolvedUrl = "about:blank";
  if (typeof urlOverride === "string" && urlOverride.length > 0) {
    src = urlOverride;
    resolvedUrl = urlOverride;
  } else {
    try {
      src = String(iframeEl.getAttribute?.("src") ?? "");
    } catch {}
    if (src && src !== "about:blank") {
      try {
        resolvedUrl = parseUrlForNode(iframeEl, src, state.pageUrl || undefined).toString();
      } catch {
        resolvedUrl = "about:blank";
      }
    }
  }
  const frameId = (iframeEl as any).__ks_iframeFrameId;
  const isCrossOriginNav =
    facadeMustBeCrossOrigin(sandbox, resolvedUrl) && !isAboutBlankUrl(resolvedUrl) && !!src;
  if (isCrossOriginNav) {
    installCrossOriginFacade(iframeEl, resolvedUrl);
    Promise.resolve().then(() => {
      emitFrameLifecycle(frameId, resolvedUrl, sandboxAttr);
      fireIframeLoad(iframeEl);
    });
    return;
  }
  if (isAboutBlankUrl(resolvedUrl) || !src) {
    installPlaceholderContentDocument(
      iframeEl,
      resolvedUrl,
      win,
      DOMParserConstructor,
      undefined,
      frameNavigationReferrer(resolvedUrl),
    );
    const pendingLoad = {};
    pendingDocumentLoads.set(iframeEl, pendingLoad);
    Promise.resolve().then(() => {
      if (pendingDocumentLoads.get(iframeEl) !== pendingLoad) return;
      pendingDocumentLoads.delete(iframeEl);
      emitFrameLifecycle(frameId, resolvedUrl, sandboxAttr);
      fireIframeLoad(iframeEl);
    });
    return;
  }
  loadDynamicIframe(iframeEl, resolvedUrl, win, DOMParserConstructor, undefined, post, sandboxAttr);
}

// The referrer a frame navigation from this document to `url` carries,
// which is what the committed frame document reports.
function frameNavigationReferrer(url: string): string {
  return determineReferrer(state.pageUrl, url, parseReferrerPolicy(startupReferrerPolicy));
}

// dom-shim's ParsedDocument reports this slot as document.referrer.
interface FrameDocument {
  _referrer?: string;
}

function setFrameReferrer(doc: FrameDocument | null, referrer: string): void {
  if (doc) doc._referrer = referrer;
}

function installPlaceholderContentDocument(
  iframeEl: any,
  url: string,
  win: any,
  DOMParserConstructor: any,
  docUrl?: string,
  // Unset for the initial about:blank document, whose referrer is its
  // creator's URL; a navigation to about:blank passes its own.
  referrer?: string,
) {
  let contentDoc: any = null;
  const documentUrl = docUrl ?? url;
  try {
    const parser = new DOMParserConstructor();
    // No doctype: an about:blank document is in quirks mode.
    contentDoc = parser.parseFromString("<html><head></head><body></body></html>", "text/html");
    if (contentDoc) (contentDoc as any)._mutable = true;
    setFrameReferrer(contentDoc, referrer ?? state.pageUrl);
    if (contentDoc && documentUrl) {
      try {
        Object.defineProperty(contentDoc, "_baseUrl", {
          value: documentUrl,
          configurable: true,
          writable: true,
        });
      } catch {}
    }
  } catch {}
  const contentWindow: any = {
    document: contentDoc,
    parent: win,
    top: win,
    frames: [],
    name: (() => {
      try {
        return String(iframeEl.getAttribute?.("name") ?? "");
      } catch {
        return "";
      }
    })(),
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent() {
      return true;
    },
  };
  setIframeFacadeLocation(contentWindow, iframeEl, url);
  contentWindow.self = contentWindow;
  contentWindow.window = contentWindow;
  contentWindow.frameElement = iframeEl;
  __decorateContentWindow(contentWindow);
  __wireContentWindowPostMessage(contentWindow, iframeEl);
  if (contentDoc) {
    try {
      Object.defineProperty(contentDoc, "defaultView", {
        value: contentWindow,
        configurable: true,
      });
    } catch {}
  }
  iframeEl.__ks_iframeContentDocument = contentDoc;
  iframeEl.__ks_iframeContentWindow = contentWindow;
}

function fetchDynamicIframeDocument(url: string, post: IframePost | undefined): Promise<Response> {
  const NAVIGATION_POST_BODY_BYTE_MASK = 0xff;
  const init: RequestInit | undefined = post
    ? {
        method: "POST",
        headers: { "content-type": post.contentType },
        body: Uint8Array.from(
          post.body,
          (character) => character.charCodeAt(0) & NAVIGATION_POST_BODY_BYTE_MASK,
        ),
      }
    : undefined;
  return trustedFetch(url, init, {
    resourceType: "Document",
    initiator: "parser",
  });
}

function warnDynamicIframeStatus(response: Response, url: string): void {
  try {
    console.warn("[kitesurf-iframe] dynamic iframe fetch " + response.status + " for " + url);
  } catch {}
}

interface DynamicIframeFetch {
  finalUrl: string;
  contentType: string | null;
  bytes: Uint8Array | null;
  refused: boolean;
}

async function fetchDynamicIframeBody(
  url: string,
  post: IframePost | undefined,
): Promise<DynamicIframeFetch> {
  const response = await fetchDynamicIframeDocument(url, post);
  const finalUrl = response && response.url ? response.url : url;
  // Check the terminal response before decoding its body. A refused document never reaches this
  // realm as protected markup.
  const policy = embeddingPolicyVerdict({
    cspHeaders: [responseHeaderGet(response, "content-security-policy")],
    xFrameOptions: [responseHeaderGet(response, "x-frame-options")],
    destinationOrigin: committedOriginOfUrl(finalUrl, `${state.opaqueOriginId}:child`),
    ancestorOrigins: currentChildAncestorOrigins(),
  });
  if (!policy.allowed) {
    try {
      await response.body?.cancel();
    } catch {}
    try {
      console.warn(
        "[kitesurf-iframe] dynamic iframe refused by " +
          (policy.directive ?? policy.reason) +
          " for " +
          finalUrl,
      );
    } catch {}
    return { finalUrl, contentType: "text/html", bytes: null, refused: true };
  }
  const contentType = responseHeaderGet(response, "content-type");
  if (response && response.ok && response.status !== 204 && response.status !== 205) {
    return {
      finalUrl,
      contentType,
      bytes: new Uint8Array(await response.arrayBuffer()),
      refused: false,
    };
  }
  if (response && !response.ok) warnDynamicIframeStatus(response, url);
  return { finalUrl, contentType, bytes: null, refused: false };
}

async function loadDynamicIframe(
  iframeEl: any,
  url: string,
  win: any,
  DOMParserConstructor: any,
  srcdoc?: string,
  post?: IframePost,
  sandboxAttr?: string | null,
) {
  let html = "";
  let characterSet = "UTF-8";
  let decodedResponse = false;
  let finalUrl = url;
  let contentType: string | null = null;
  try {
    let bytes: Uint8Array | null = null;
    if (srcdoc !== undefined) {
      html = srcdoc;
      decodedResponse = true;
      contentType = "text/html";
    } else {
      const blob = state.blobUrls.get(url);
      if (blob) {
        contentType = blob.type || null;
        bytes = new Uint8Array(await blob.arrayBuffer());
      } else {
        const fetched = await fetchDynamicIframeBody(url, post);
        finalUrl = fetched.finalUrl;
        contentType = fetched.contentType;
        if (fetched.refused) {
          // Replace any previously displayed child with a blank document.
          html = "<!doctype html><html><head></head><body></body></html>";
          decodedResponse = true;
        } else {
          bytes = fetched.bytes;
        }
      }
    }
    if (bytes !== null) {
      const decoded = decodeHtmlBytes(bytes, contentType ?? "");
      html = decoded.html;
      characterSet = ks_encoding_name(decoded.charset) ?? "UTF-8";
      decodedResponse = true;
    }
  } catch (err) {
    try {
      console.warn(
        "[kitesurf-iframe] dynamic iframe fetch failed for " + url + ":",
        err instanceof Error ? err.message : String(err),
      );
    } catch {}
  }
  html = html.replace(/<script\b[^>]*>[\s\S]*?<\/script\s*>/gi, "");
  let newDoc: Record<string, unknown> | null = null;
  if (decodedResponse) {
    try {
      const parser = new DOMParserConstructor();
      const parserMime = pickDomParserMime(contentType);
      const parsedDocument: unknown = parser.parseFromString(html, parserMime);
      if (isObjectRecord(parsedDocument)) {
        parsedDocument._mutable = true;
        parsedDocument._characterSet = characterSet;
        newDoc = parsedDocument;
      }
    } catch (err) {
      try {
        console.warn(
          "[kitesurf-iframe] dynamic iframe parse failed for " + url + ":",
          err instanceof Error ? err.message : String(err),
        );
      } catch {}
    }
  }
  if (newDoc) {
    // A facade parsed in this realm must not carry an inline handler from a script-disabled child.
    if (!childSandbox(sandboxAttr ?? null).scripts) stripInlineHandlers(newDoc);
    try {
      Object.defineProperty(newDoc, "_baseUrl", {
        value:
          srcdoc !== undefined ? state.document?.baseURI || state.pageUrl || finalUrl : finalUrl,
        configurable: true,
        writable: true,
      });
    } catch {}
    setFrameReferrer(newDoc, frameNavigationReferrer(finalUrl));
    const existingWin = iframeEl.__ks_iframeContentWindow;
    if (existingWin) {
      existingWin.document = newDoc;
      setIframeFacadeLocation(existingWin, iframeEl, finalUrl);
      try {
        Object.defineProperty(newDoc, "defaultView", {
          value: existingWin,
          configurable: true,
        });
      } catch {}
    }
    iframeEl.__ks_iframeContentDocument = newDoc;
  } else {
    const placeholderDoc: unknown = iframeEl.__ks_iframeContentDocument;
    if (isObjectRecord(placeholderDoc)) {
      try {
        if (!Reflect.set(placeholderDoc, "_characterSet", characterSet, placeholderDoc)) {
          throw new TypeError("Failed to set iframe placeholder character set");
        }
      } catch (error) {
        console.warn("[kitesurf-iframe] failed to set placeholder character set", {
          frameId: iframeEl.__ks_iframeFrameId,
          error,
        });
      }
      try {
        Object.defineProperty(placeholderDoc, "_baseUrl", {
          value: finalUrl,
          configurable: true,
          writable: true,
        });
      } catch {}
      setFrameReferrer(placeholderDoc, frameNavigationReferrer(finalUrl));
      const parserMime = pickDomParserMime(contentType);
      if (parserMime !== "text/html") {
        try {
          Reflect.set(placeholderDoc, "_contentType", parserMime, placeholderDoc);
        } catch {}
        try {
          Reflect.set(placeholderDoc, "_isXml", true, placeholderDoc);
        } catch {}
      }
    }
    const existingWin = iframeEl.__ks_iframeContentWindow;
    if (existingWin) {
      setIframeFacadeLocation(existingWin, iframeEl, finalUrl);
    }
  }
  const frameId = (iframeEl as any).__ks_iframeFrameId;
  registerSameOriginIframe(frameId, iframeEl);
  emitFrameLifecycle(frameId, finalUrl, sandboxAttr);
  fireIframeLoad(iframeEl);
}

function emitFrameLifecycle(frameId: unknown, url: string, sandbox?: string | null): void {
  if (typeof frameId !== "string") return;
  sendUpstreamEvent({
    event: "kitesurf.frameNavigated",
    params: { frameId, url, sandbox: sandbox ?? null },
  });
  sendUpstreamEvent({
    event: "kitesurf.frameLifecycle",
    params: { frameId, name: "DOMContentLoaded" },
  });
  sendUpstreamEvent({ event: "kitesurf.frameLifecycle", params: { frameId, name: "load" } });
  sendUpstreamEvent({ event: "kitesurf.frameStoppedLoading", params: { frameId } });
}

function dispatchWindowUnload(): void {
  if (!state.window) return;
  dispatchLifecycle(state.window, "beforeunload", { bubbles: false, cancelable: true });
  dispatchLifecycle(state.window, "pagehide", { bubbles: false });
  dispatchLifecycle(state.window, "unload", { bubbles: false });
}

setInlineHandlerGate(inlineHandlerAllowed);
setEventListenerGate(() => !state.scriptExecutionDisabled);

function compileEventAttribute(element: any, handlerName: string): void {
  try {
    if (typeof element?.[handlerName] === "function") return;
    const handlerSource = element?.getAttribute?.(handlerName);
    if (typeof handlerSource !== "string" || handlerSource.length === 0) return;
    if (!inlineHandlerAllowed(handlerName)) return;
    let eventHandler: Function;
    try {
      eventHandler = new Function("event", handlerSource);
    } catch {
      return;
    }
    try {
      element[handlerName] = eventHandler;
    } catch {}
  } catch {}
}

// Returns one of DOMParser's supported types, as parseFromString declares
// them, so the return type is the inferred union of the literals below.
function pickDomParserMime(contentType: string | null | undefined) {
  if (typeof contentType !== "string" || contentType.length === 0) {
    return "text/html";
  }
  const mediaType = contentType.split(";")[0].trim().toLowerCase();
  if (mediaType === "text/html") return "text/html";
  if (mediaType === "application/xhtml+xml") return "application/xhtml+xml";
  if (mediaType === "image/svg+xml") return "image/svg+xml";
  if (mediaType === "application/xml" || mediaType === "text/xml") return "application/xml";
  return "text/html";
}

// The media type of a Content-Type header without parameters, lowercased, or
// null when the header is absent or empty. `document.contentType` reports this
// form, not the DOMParser type the tree was built with.
function mediaTypeEssence(contentType: string | null | undefined): string | null {
  if (typeof contentType !== "string" || contentType.trim().length === 0) return null;
  return contentType.split(";")[0].trim().toLowerCase() || null;
}

interface DocumentDoctypeInfo {
  name: string;
  publicId: string;
  systemId: string;
}

// The doctype is at the start of the source, so a bounded prefix finds it without
// decoding the whole document before the source is released.
const DOCTYPE_SCAN_BYTES = 4096;
// Skips the BOM, whitespace, XML declarations, and HTML comments in linear time
// without nested-quantifier regex backtracking.
function skipLeadingMarkup(text: string): number {
  let pos = 0;
  const len = text.length;
  while (pos < len) {
    const ch = text.charCodeAt(pos);
    if (ch === 0xfeff || ch === 0x20 || ch === 0x09 || ch === 0x0a || ch === 0x0d || ch === 0x0c) {
      pos++;
      continue;
    }
    if (text.startsWith("<!--", pos)) {
      const end = text.indexOf("-->", pos + 4);
      if (end === -1) return len;
      pos = end + 3;
      continue;
    }
    if (text.startsWith("<?", pos)) {
      const end = text.indexOf("?>", pos + 2);
      if (end === -1) return len;
      pos = end + 2;
      continue;
    }
    break;
  }
  return pos;
}

// The source's leading doctype, parsed like parser.ts's leadingDoctype. HTML
// lowercases the name; XML/XHTML keeps it, because the tokenizer is case-sensitive.
function leadingDoctypeInfo(
  source: NavigateSource,
  docContentType: string,
): DocumentDoctypeInfo | null {
  let prefix: string;
  try {
    prefix = new TextDecoder().decode(source.utf8.subarray(0, DOCTYPE_SCAN_BYTES));
  } catch {
    return null;
  }
  const start = skipLeadingMarkup(prefix);
  if (prefix.slice(start, start + 9).toLowerCase() !== "<!doctype") return null;
  const gt = prefix.indexOf(">", start + 9);
  if (gt === -1) return null;
  const body = prefix.slice(start + 9, gt);
  const nameMatch = /^\s+([^\s]+)/.exec(body);
  const name = nameMatch?.[1] ?? "";
  const rest = nameMatch ? body.slice(nameMatch[0].length) : body;
  const quoted = (text: string) => /^\s*("([^"]*)"|'([^']*)')/.exec(text);
  let publicId = "";
  let systemId = "";
  const keyword = /^\s*(public|system)/i.exec(rest);
  if (keyword) {
    let after = rest.slice(keyword[0].length);
    const first = quoted(after);
    if (first) {
      const value = first[2] ?? first[3] ?? "";
      after = after.slice(first[0].length);
      if ((keyword[1] ?? "").toLowerCase() === "public") {
        publicId = value;
        const second = quoted(after);
        if (second) systemId = second[2] ?? second[3] ?? "";
      } else {
        systemId = value;
      }
    }
  }
  return {
    name: docContentType === "text/html" ? name.toLowerCase() : name,
    publicId,
    systemId,
  };
}

// Transform-only (ink) damage clips each node's ink rect at the last record and now, so the old
// position is cleared. A node with no recorded rect forces one full frame.
const inkRects = new Map<number, number[]>();
const MAX_TRACKED_INK_RECTS = 64;
const MAX_PARTIAL_DAMAGE_CANDIDATES = 256;
const MAX_PARTIAL_DAMAGE_COVERAGE = 0.6;
const MAX_SCENE_CLIP_DIMENSION_PX = 2_560;

function readInkRect(paint: DomHandle, id: number): number[] | undefined {
  let rect: Float64Array | undefined;
  try {
    rect = paint.inkRect(id);
  } catch {
    return undefined;
  }
  return rect && rect.length === 4 ? Array.from(rect) : undefined;
}

// Partial clips pad damaged border boxes (or ink rects for transform-only damage) by this much.
// It is a heuristic: a large box-shadow, outline or filter can paint past it and leave stale
// pixels until the next full frame, because blitz exposes no ink-overflow rects.
const DAMAGE_INK_PADDING_PX = 8;
const MAX_PINNED_SCROLL_RECTS = 8;

let pinnedAtRecord: Map<number, number[]> | undefined;

function readPinnedRects(paint: DomHandle): Map<number, number[]> | undefined {
  const PINNED_RECT_VALUES_PER_RECORD = 5;
  let rectData: Float64Array | undefined;
  try {
    rectData = paint.pinnedRects();
  } catch {
    return undefined;
  }
  if (!rectData || rectData.length / PINNED_RECT_VALUES_PER_RECORD > MAX_PINNED_SCROLL_RECTS)
    return undefined;
  const pinnedRects = new Map<number, number[]>();
  for (
    let i = 0;
    i + PINNED_RECT_VALUES_PER_RECORD <= rectData.length;
    i += PINNED_RECT_VALUES_PER_RECORD
  ) {
    pinnedRects.set(rectData[i], [
      rectData[i + 1] - state.scrollX,
      rectData[i + 2] - state.scrollY,
      rectData[i + 3],
      rectData[i + 4],
    ]);
  }
  return pinnedRects;
}

function scrollPatches(
  scrollDeltaX: number,
  scrollDeltaY: number,
  viewportWidth: number,
  viewportHeight: number,
  pinnedRects: Map<number, number[]> | undefined,
): number[][] | string {
  if (Math.abs(scrollDeltaX) >= viewportWidth || Math.abs(scrollDeltaY) >= viewportHeight)
    return "scrollFar";
  if (!pinnedRects || !pinnedAtRecord || pinnedRects.size !== pinnedAtRecord.size) {
    return "scrollPinned";
  }
  const patches: number[][] = [];
  let totalArea = 0;
  const addRect = (
    rectX: number,
    rectY: number,
    rectWidth: number,
    rectHeight: number,
    padding: number,
  ) => {
    const x0 = Math.max(0, Math.floor(rectX - padding));
    const y0 = Math.max(0, Math.floor(rectY - padding));
    const x1 = Math.min(viewportWidth, Math.ceil(rectX + rectWidth + padding));
    const y1 = Math.min(viewportHeight, Math.ceil(rectY + rectHeight + padding));
    if (x1 <= x0 || y1 <= y0) return;
    patches.push([x0, y0, x1 - x0, y1 - y0]);
    totalArea += (x1 - x0) * (y1 - y0);
  };
  if (scrollDeltaY !== 0) {
    addRect(
      0,
      scrollDeltaY > 0 ? viewportHeight - scrollDeltaY : 0,
      viewportWidth,
      Math.abs(scrollDeltaY),
      0,
    );
  }
  if (scrollDeltaX !== 0) {
    addRect(
      scrollDeltaX > 0 ? viewportWidth - scrollDeltaX : 0,
      0,
      Math.abs(scrollDeltaX),
      viewportHeight,
      0,
    );
  }
  for (const [id, [x, y, width, height]] of pinnedRects) {
    const previousRect = pinnedAtRecord.get(id);
    if (!previousRect) return "scrollPinned";
    addRect(x, y, width, height, DAMAGE_INK_PADDING_PX);
    addRect(
      previousRect[0] - scrollDeltaX,
      previousRect[1] - scrollDeltaY,
      previousRect[2],
      previousRect[3],
      DAMAGE_INK_PADDING_PX,
    );
  }
  return totalArea <= MAX_PARTIAL_DAMAGE_COVERAGE * viewportWidth * viewportHeight
    ? patches
    : "cutoff";
}

interface SceneClip {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface SceneClipInput {
  x: number;
  y: number;
  width: number;
  height: number;
}

function readSceneClip(value: unknown): SceneClipInput | null {
  if (!isObjectRecord(value)) return null;
  const { x, y, width, height } = value;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !(width > 0) ||
    !(height > 0)
  ) {
    return null;
  }
  return { x, y, width, height };
}

function isUnknownArray(value: unknown): value is unknown[] {
  return Array.isArray(value);
}

function isStringArray(value: unknown): value is string[] {
  return isUnknownArray(value) && value.every((entry) => typeof entry === "string");
}

function isNumberArray(value: unknown): value is number[] {
  return isUnknownArray(value) && value.every((entry) => typeof entry === "number");
}

interface PartialDamageRead {
  skipReason: string;
  candidates: Set<number> | null;
  inkIds: number[];
}

function partialDamageFailure(skipReason: string): PartialDamageRead {
  return { skipReason, candidates: null, inkIds: [] };
}

function readPartialDamageSummary(paint: DomHandle, epochDamage: Set<number>): PartialDamageRead {
  try {
    if (typeof paint.takeDamageSummary !== "function") return partialDamageFailure("noWasmEntry");
    try {
      if (typeof paint.resolveLayout === "function") paint.resolveLayout();
    } catch {}
    const raw = paint.takeDamageSummary() || "";
    const summaryValue: unknown = raw ? JSON.parse(raw) : null;
    if (!summaryValue) return partialDamageFailure("noSummary");
    if (!isObjectRecord(summaryValue)) return partialDamageFailure("layoutDamage:");
    if (summaryValue.layoutOverflow || summaryValue.paintOverflow) {
      return partialDamageFailure("overflow");
    }
    const layout = summaryValue.layout;
    if (!isUnknownArray(layout) || layout.length > 0) {
      const names: unknown = layout || [];
      if (!isUnknownArray(names)) return partialDamageFailure("summaryThrew");
      const MAX_LAYOUT_DAMAGE_NAMES_LOGGED = 6;
      return partialDamageFailure(
        "layoutDamage:" + names.slice(0, MAX_LAYOUT_DAMAGE_NAMES_LOGGED).join(","),
      );
    }
    const paintNodes = summaryValue.paint;
    if (!isUnknownArray(paintNodes)) {
      return { skipReason: "", candidates: null, inkIds: [] };
    }
    const candidates = new Set<number>();
    for (const id of paintNodes) candidates.add(Number(id) | 0);
    for (const id of epochDamage) candidates.add(id | 0);
    const inkIds: number[] = [];
    if (isUnknownArray(summaryValue.ink)) {
      for (const id of summaryValue.ink) inkIds.push(Number(id) | 0);
    }
    return { skipReason: "", candidates, inkIds };
  } catch {
    return partialDamageFailure("summaryThrew");
  }
}

interface PartialDamageRectOptions {
  paint: DomHandle;
  candidates: Set<number>;
  inkIds: number[];
  inkNow: Map<number, number[]>;
  viewportWidth: number;
  viewportHeight: number;
  sinceSeq: number | null;
  hasClip: boolean;
}

interface PartialDamageRectResult {
  clip: SceneClip | null;
  offscreen: boolean;
  skipReason: string;
}

// wasm-bindgen exposes this `JsValue` as `any`; validate the Rust `Rect` fields at the boundary.
function isWasmBoundingRect(
  value: unknown,
): value is Record<string, unknown> & { x: number; y: number; width: number; height: number } {
  return (
    isObjectRecord(value) &&
    typeof value.x === "number" &&
    typeof value.y === "number" &&
    typeof value.width === "number" &&
    typeof value.height === "number"
  );
}

// DOM.getContentQuads wants one rect per line box, so an inline element that wraps yields a rect
// per line instead of one bounding rect.
function contentRectsFor(
  paint: { getContentRects?: (id: number) => unknown },
  id: number,
): Array<{ x: number; y: number; width: number; height: number }> | null {
  if (typeof paint.getContentRects !== "function") return null;
  try {
    const rects = paint.getContentRects(id);
    if (!Array.isArray(rects)) return null;
    const viewportRects = rects.filter(isWasmBoundingRect).map(toViewportRect);
    return viewportRects.length > 0 ? viewportRects : null;
  } catch {
    return null;
  }
}

// Wasm reports layout rects in document coordinates; CDP wants viewport ones.
function toViewportRect(rect: { x: number; y: number; width: number; height: number }): {
  x: number;
  y: number;
  width: number;
  height: number;
} {
  return {
    x: (Number(rect.x) || 0) - state.scrollX,
    y: (Number(rect.y) || 0) - state.scrollY,
    width: Number(rect.width) || 0,
    height: Number(rect.height) || 0,
  };
}

function readPartialDamageRect(
  value: unknown,
): { x: number; y: number; width: number; height: number } | null {
  if (!value || !isObjectRecord(value)) return null;
  const width = Number(value.width);
  const height = Number(value.height);
  if (!(width > 0) || !(height > 0)) return null;
  return { x: Number(value.x) || 0, y: Number(value.y) || 0, width, height };
}

function partialDamageClip(options: PartialDamageRectOptions): PartialDamageRectResult {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let ok = true;
  const addRect = (x: number, y: number, width: number, height: number): void => {
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x + width > maxX) maxX = x + width;
    if (y + height > maxY) maxY = y + height;
  };
  for (const id of options.candidates) {
    let rawRect: unknown;
    try {
      rawRect = options.paint.getBoundingClientRect(id);
    } catch {
      ok = false;
      break;
    }
    const rect = readPartialDamageRect(rawRect);
    if (!rect) {
      ok = false;
      break;
    }
    addRect(rect.x, rect.y, rect.width, rect.height);
  }
  let skipReason = "";
  for (const id of ok ? options.inkIds : []) {
    const previousInkRect = inkRects.get(id);
    const currentInkRect = readInkRect(options.paint, id);
    if (currentInkRect) options.inkNow.set(id, currentInkRect);
    if (!previousInkRect) skipReason = "inkFirst";
    if (!previousInkRect || !currentInkRect) {
      ok = false;
      break;
    }
    addRect(previousInkRect[0], previousInkRect[1], previousInkRect[2], previousInkRect[3]);
    addRect(currentInkRect[0], currentInkRect[1], currentInkRect[2], currentInkRect[3]);
  }
  if (!ok || maxX <= minX || maxY <= minY) {
    return { clip: null, offscreen: false, skipReason: skipReason || "rectFail" };
  }
  const clipX = Math.max(0, Math.floor(minX - DAMAGE_INK_PADDING_PX));
  const clipY = Math.max(0, Math.floor(minY - DAMAGE_INK_PADDING_PX));
  const clipWidth = Math.ceil(maxX + DAMAGE_INK_PADDING_PX) - clipX;
  const clipHeight = Math.ceil(maxY + DAMAGE_INK_PADDING_PX) - clipY;
  if (
    options.sinceSeq !== null &&
    !options.hasClip &&
    options.viewportWidth > 0 &&
    options.viewportHeight > 0 &&
    (clipX >= state.scrollX + options.viewportWidth ||
      clipY >= state.scrollY + options.viewportHeight ||
      clipX + clipWidth <= state.scrollX ||
      clipY + clipHeight <= state.scrollY)
  ) {
    return { clip: null, offscreen: true, skipReason: "" };
  }
  const coverage =
    options.viewportWidth > 0 && options.viewportHeight > 0
      ? (clipWidth * clipHeight) / (options.viewportWidth * options.viewportHeight)
      : 1;
  if (clipWidth > 0 && clipHeight > 0 && coverage <= MAX_PARTIAL_DAMAGE_COVERAGE) {
    return {
      clip: { x: clipX, y: clipY, w: clipWidth, h: clipHeight },
      offscreen: false,
      skipReason: "",
    };
  }
  return { clip: null, offscreen: false, skipReason: "cutoff" };
}

interface PartialSceneOptions {
  paint: DomHandle;
  allowPartial: boolean;
  clientWire: boolean;
  epochLayoutDirty: boolean;
  baseSeq: number;
  epochBase: number;
  scrolled: boolean;
  allowScrollShift: boolean;
  scrollDeltaX: number;
  scrollDeltaY: number;
  sinceSeq: number | null;
  hasClip: boolean;
  epochDamage: Set<number>;
  viewportWidth: number;
  viewportHeight: number;
}

interface PartialScenePlan {
  skipReason: string;
  scrollClips: number[][];
  pinnedNow: Map<number, number[]> | undefined;
  inkIds: number[];
  inkNow: Map<number, number[]>;
  partialClip: SceneClip | null;
  unchangedReason: "noDamage" | "offscreen" | null;
}

// A partial composites onto the client's retained frame, so it needs the client's painted base to
// be this epoch's base, with no unshiftable scroll or resize since. The client checks the base too.
function planPartialScene(options: PartialSceneOptions): PartialScenePlan {
  let skipReason = "";
  if (!options.allowPartial) skipReason = "off";
  else if (options.clientWire) skipReason = "clientWire";
  else if (options.epochLayoutDirty) skipReason = "opaquePaint";
  else if (options.baseSeq < 0 || options.baseSeq !== options.epochBase) skipReason = "base";
  else if (options.scrolled && !options.allowScrollShift) skipReason = "scroll";
  else if (
    state.paintViewportW !== state.lastRecordViewportW ||
    state.paintViewportH !== state.lastRecordViewportH
  ) {
    skipReason = "resize";
  }
  let scrollClips: number[][] = [];
  let pinnedNow: Map<number, number[]> | undefined;
  let inkIds: number[] = [];
  const inkNow = new Map<number, number[]>();
  let partialClip: SceneClip | null = null;
  let unchangedReason: PartialScenePlan["unchangedReason"] = null;
  const plan = (): PartialScenePlan => ({
    skipReason,
    scrollClips,
    pinnedNow,
    inkIds,
    inkNow,
    partialClip,
    unchangedReason,
  });
  if (skipReason !== "") return plan();

  const damage = readPartialDamageSummary(options.paint, options.epochDamage);
  skipReason = damage.skipReason;
  inkIds = damage.inkIds;
  if (skipReason !== "") return plan();
  let candidates = damage.candidates;
  if (options.scrolled && candidates) {
    if (candidates.size > 0 || inkIds.length > 0) {
      skipReason = "scrollDamage";
    } else {
      pinnedNow = readPinnedRects(options.paint);
      const patchResult = scrollPatches(
        options.scrollDeltaX,
        options.scrollDeltaY,
        options.viewportWidth,
        options.viewportHeight,
        pinnedNow,
      );
      if (typeof patchResult === "string") skipReason = patchResult;
      else scrollClips = patchResult;
    }
    candidates = null;
  }
  if (
    options.sinceSeq !== null &&
    candidates &&
    candidates.size === 0 &&
    inkIds.length === 0 &&
    !isAnimating()
  ) {
    unchangedReason = "noDamage";
    return plan();
  }
  const damageCount = candidates ? candidates.size + inkIds.length : 0;
  if (candidates && damageCount === 0) skipReason = "noCandidates";
  if (damageCount > MAX_PARTIAL_DAMAGE_CANDIDATES) skipReason = "tooMany";
  if (candidates && damageCount > 0 && damageCount <= MAX_PARTIAL_DAMAGE_CANDIDATES) {
    const rectPlan = partialDamageClip({
      paint: options.paint,
      candidates,
      inkIds,
      inkNow,
      viewportWidth: options.viewportWidth,
      viewportHeight: options.viewportHeight,
      sinceSeq: options.sinceSeq,
      hasClip: options.hasClip,
    });
    if (rectPlan.offscreen) unchangedReason = "offscreen";
    else if (rectPlan.clip) partialClip = rectPlan.clip;
    else if (skipReason === "") skipReason = rectPlan.skipReason;
  }
  return plan();
}

interface ScenePatch {
  clip: SceneClip;
  scene: Uint8Array;
}

interface ScrollScenePatches {
  scene: Uint8Array | null;
  partialClip: SceneClip | null;
  patches: ScenePatch[];
}

function renderScrollScenePatches(
  renderClip: DomHandle["renderSceneClip"],
  scrollClips: number[][],
  scrollX: number,
  scrollY: number,
  clientWire: boolean,
): ScrollScenePatches {
  let scene: Uint8Array | null = null;
  let partialClip: SceneClip | null = null;
  const patches: ScenePatch[] = [];
  for (const [x, y, width, height] of scrollClips) {
    const clip = { x: x + scrollX, y: y + scrollY, w: width, h: height };
    const patchScene = renderClip(
      clip.x,
      clip.y,
      Math.min(MAX_SCENE_CLIP_DIMENSION_PX, width),
      Math.min(MAX_SCENE_CLIP_DIMENSION_PX, height),
      false,
      clientWire,
      false,
    );
    if (!patchScene || patchScene.length === 0) {
      throw new Error("renderSceneClip returned empty");
    }
    if (!scene) {
      scene = patchScene;
      partialClip = clip;
    } else {
      patches.push({ clip, scene: patchScene });
    }
  }
  return { scene, partialClip, patches };
}

let awaitingIframeInstalls = false;
const IFRAME_INSTALL_WAIT_MS = 5_000;

const TLA_SETTLE_BUDGET_MS = 1_500;

function markFramePerformanceLoad(iframeElement: any): void {
  try {
    const contentWindow: unknown = iframeElement?.__ks_iframeContentWindow;
    if (contentWindow === null || typeof contentWindow !== "object") return;
    const framePerformance: unknown = Reflect.get(contentWindow, "performance", contentWindow);
    if (framePerformance === null || typeof framePerformance !== "object") return;
    const mark: unknown = Reflect.get(framePerformance, "__ksMarkLoadEvent", framePerformance);
    if (typeof mark === "function") Reflect.apply(mark, framePerformance, []);
  } catch {}
}

function fireIframeLoad(iframeElement: any) {
  markFramePerformanceLoad(iframeElement);
  try {
    const EventConstructor = ksEventCtors.Event;
    if (!EventConstructor) return;
    compileEventAttribute(iframeElement, "onload");
    const event = new EventConstructor("load", { bubbles: false, cancelable: false });

    try {
      iframeElement.dispatchEvent?.(event);
    } catch {}
  } catch {}
}

installResourceFetchBridge();
ksInternals.fontsReady = async (loadRequest) => {
  if (fontDeferActive()) {
    await awaitDeferredFonts();
  }
  // Apply the document's stylesheets before asking for faces: the faces they declare only
  // exist once the sheet is applied, and a sheet can land after this call.
  discoverFontFaces();
  if (loadRequest && loadRequest.families.length > 0 && loadRequest.text.length > 0) {
    // document.fonts.load() names a font and sample text, so it fetches matching faces; .ready
    // only waits for faces already used by styles.
    for (let attempt = 0; attempt < 4; attempt++) {
      loadFontFaces(loadRequest);
      if (fontsInflightCount() > 0) break;
      await nativeSleep(1);
      discoverFontFaces();
    }
  }
  return fontsIdle();
};
ksInternals.fontsInflightCount = fontsInflightCount;
ksInternals.demandDeferredFonts = demandDeferredFonts;
installFetchShim();
installConsoleWrapper();
// Install deferral after the fetch shim so retries still use the page's outbound path.
installDeferShim();
captureTrustedFetch();
installPromiseRejectionEvents(__ks_dispatchTrusted);
// An exception raised after load, by a timer or a rejection, waits for no command: the engine
// drains its buffer on this wake, since only DOM-enabled sessions get the periodic drain.
let exceptionWakeQueued = false;
setExceptionPushedHook(() => {
  if (exceptionWakeQueued) return;
  exceptionWakeQueued = true;
  nativeSetTimeout(() => {
    exceptionWakeQueued = false;
    sendUpstreamEvent({ event: "kitesurf.exceptionsPending", params: {} });
  }, 0);
});

let __ksSpanBuf: string[] = [];
let __ksSpanFlushScheduled = false;
let __ksSpanHookArmed = false;
let __ksSpanTotal = 0;
let __ksSpanCapped = false;
const __KS_SPAN_FLUSH_HIGH_WATER = 512;
const __KS_SPAN_BUDGET = 5000;

const EMPTY_KEYS = new Uint8Array(0);

function resourceHashes(value: unknown): Uint8Array {
  if (value === undefined || value === null) return EMPTY_KEYS;
  if (value instanceof Uint8Array) return value;
  throw new TypeError("Resource hashes must be a Uint8Array");
}

function armSpanSink(self: any, traced: boolean): void {
  const sink = self?.env?.KS_SPAN_SINK;
  if (!traced || !sink) {
    if (__ksSpanHookArmed) {
      try {
        ks_set_emit_hook(null);
      } catch {}
      __ksSpanHookArmed = false;
    }
    return;
  }
  __ksSpanTotal = 0;
  __ksSpanCapped = false;
  if (__ksSpanHookArmed) return;
  __ksSpanHookArmed = true;
  const flush = () => {
    __ksSpanFlushScheduled = false;
    if (__ksSpanBuf.length === 0) return;
    const batch = __ksSpanBuf;
    __ksSpanBuf = [];
    const flushPromise = Promise.resolve()
      .then(() => sink.emit(batch))
      .catch(() => {});
    try {
      self.ctx.waitUntil(flushPromise);
    } catch {}
  };
  const schedule = () => {
    if (__ksSpanBuf.length >= __KS_SPAN_FLUSH_HIGH_WATER) {
      flush();
      return;
    }
    if (__ksSpanFlushScheduled) return;
    __ksSpanFlushScheduled = true;
    try {
      nativeSetTimeout(flush, 0);
    } catch {
      queueMicrotask(flush);
    }
  };
  try {
    ks_set_emit_hook((rec: string) => {
      if (__ksSpanTotal >= __KS_SPAN_BUDGET) {
        if (!__ksSpanCapped) {
          __ksSpanCapped = true;
          __ksSpanBuf.push(
            `{"name":"child.spans.capped","attributes":[{"key":"budget","value":{"intValue":"${__KS_SPAN_BUDGET}"}}]}`,
          );
          schedule();
        }
        return;
      }
      __ksSpanTotal++;
      __ksSpanBuf.push(rec);
      schedule();
    });
  } catch {
    __ksSpanHookArmed = false;
  }
}

const MAX_ANCESTOR_STYLE_HOPS = 128;

interface MouseTarget extends ShimElement {
  parentNode?: MouseTarget | null;
  childNodes?: ArrayLike<MouseTarget>;
  disabled?: boolean;
  pseudo?: (name: string) => unknown;
  setAttribute?: (name: string, value: string) => void;
  removeAttribute?: (name: string) => void;
  form?: (NonNullable<ShimElement["form"]> & { reset?: () => void }) | null;
}

type AttributeTarget = MouseTarget &
  Required<Pick<MouseTarget, "hasAttribute" | "setAttribute" | "removeAttribute">>;
function hasAttributeMethods(node: MouseTarget): node is AttributeTarget {
  return (
    typeof node.hasAttribute === "function" &&
    typeof node.setAttribute === "function" &&
    typeof node.removeAttribute === "function"
  );
}

type TextControl = ShimElement & Required<Pick<ShimElement, "setSelectionRange">>;
function isTextControl(node: ShimElement | null): node is TextControl {
  if (!node) return false;
  const tag = (node.tagName || "").toUpperCase();
  return (tag === "INPUT" || tag === "TEXTAREA") && typeof node.setSelectionRange === "function";
}

type MouseInputEvent = NonNullable<Parameters<BuildDocumentResult["__ks_activateLabel"]>[1]> &
  Partial<InstanceType<BuildDocumentResult["WheelEvent"]>>;

// A wheel gesture keeps the document point its first event hit-tested. Scrolling can move a
// different element under the pointer, but every event in the gesture still targets the element
// the gesture started on. The engine marks continuations; any other input starts a new gesture.
let wheelTransactionPoint: { x: number; y: number } | null = null;

function wheelPointFor(
  clientX: number,
  clientY: number,
  continuing: boolean,
): { x: number; y: number } {
  if (!continuing || !wheelTransactionPoint) {
    wheelTransactionPoint = { x: clientX + state.scrollX, y: clientY + state.scrollY };
  }
  return wheelTransactionPoint;
}

function endWheelTransaction(): void {
  wheelTransactionPoint = null;
}

function mouseTargetAtPoint(
  eventType: string,
  clientX: number,
  clientY: number,
  event: MouseInputEvent,
  docPoint?: { x: number; y: number } | null,
): MouseTarget | null {
  const hitX = docPoint ? docPoint.x : clientX + state.scrollX;
  const hitY = docPoint ? docPoint.y : clientY + state.scrollY;
  let targetEl: MouseTarget | null = null;
  try {
    const paint = ensurePaintDom();
    if (!paint) return null;
    try {
      if (typeof paint.resolveLayout === "function") paint.resolveLayout();
    } catch {}
    let paintHitId: unknown;
    try {
      paintHitId = paint.elementAtDocumentPoint(hitX, hitY);
    } catch {
      invalidatePaintDom();
      paintHitId = -1;
    }
    if (typeof paintHitId === "number" && paintHitId >= 0) {
      targetEl = state.resolveNodeId(paintHitId);
    }
    if (
      targetEl &&
      eventType !== "mousemove" &&
      eventType !== "wheel" &&
      typeof paint.pseudoKindAtPoint === "function" &&
      typeof targetEl.pseudo === "function"
    ) {
      try {
        const kind = paint.pseudoKindAtPoint(hitX, hitY);
        if (kind === 1 || kind === 2) {
          event.pseudoTarget = targetEl.pseudo(kind === 1 ? "::before" : "::after");
        }
      } catch {}
    }
  } catch {
    targetEl = null;
  }
  return targetEl;
}

function readCaretPosition(value: unknown): { nodeId: number; offset: number } | null {
  if (!Array.isArray(value)) return null;
  const nodeId: unknown = value[0];
  const offset: unknown = value[1];
  return typeof nodeId === "number" && typeof offset === "number" ? { nodeId, offset } : null;
}

function updateCaretSelection(
  caretNode: ShimElement | null,
  offset: number,
  eventType: string,
  event: MouseInputEvent,
  targetEl: MouseTarget | null,
  clientX: number,
  clientY: number,
): void {
  if (isTextControl(caretNode)) {
    const valueLength = String(caretNode.value || "").length;
    const safeOffset = Math.max(0, Math.min(Number(offset) || 0, valueLength));
    const start =
      typeof caretNode.selectionStart === "number" ? caretNode.selectionStart : safeOffset;
    const end = typeof caretNode.selectionEnd === "number" ? caretNode.selectionEnd : start;
    if (eventType === "mousemove") {
      const anchor = __ksControlCaretAnchor;
      if (anchor?.el === caretNode) {
        const direction = safeOffset < anchor.offset ? "backward" : "forward";
        caretNode.setSelectionRange(
          Math.min(anchor.offset, safeOffset),
          Math.max(anchor.offset, safeOffset),
          direction,
        );
      }
      return;
    }
    if (event.shiftKey) {
      const anchor = caretNode.selectionDirection === "backward" ? end : start;
      caretNode.setSelectionRange(
        Math.min(anchor, safeOffset),
        Math.max(anchor, safeOffset),
        safeOffset < anchor ? "backward" : "forward",
      );
      __ksControlCaretAnchor = { el: caretNode, offset: anchor };
    } else if (typeof caretNode.__ksCollapseSelectionTo === "function") {
      caretNode.__ksCollapseSelectionTo(safeOffset);
      __ksControlCaretAnchor = { el: caretNode, offset: safeOffset };
    } else {
      caretNode.setSelectionRange(safeOffset, safeOffset);
      __ksControlCaretAnchor = { el: caretNode, offset: safeOffset };
    }
    if (event.button === 0) {
      __ksCaretDragActive = true;
      __ksCaretDragOrigin = { x: clientX, y: clientY };
    }
    return;
  }

  const documentNode = state.document;
  const selection =
    documentNode && typeof documentNode.getSelection === "function"
      ? documentNode.getSelection()
      : null;
  if (!caretNode || !selection) return;
  if (eventType === "mousemove") {
    if (selection.rangeCount > 0) selection.extend(caretNode, offset);
    return;
  }
  if (event.shiftKey && !findAnchorAncestor(targetEl)) {
    if (selection.rangeCount > 0) selection.extend(caretNode, offset);
    else selection.collapse(caretNode, offset);
    return;
  }
  selection.collapse(caretNode, offset);
  if (event.button === 0 && !event.shiftKey) {
    __ksCaretDragActive = true;
    __ksCaretDragOrigin = { x: clientX, y: clientY };
  }
}

function updateCaretFromMouse(
  eventType: string,
  event: MouseInputEvent,
  targetEl: MouseTarget | null,
  clientX: number,
  clientY: number,
): void {
  try {
    const paint = ensurePaintDom();
    if (!paint || typeof paint.caretFromPoint !== "function") return;
    // wasm-bindgen types this result as `any`; Rust returns null or [node id, offset].
    const caretPosition = readCaretPosition(
      paint.caretFromPoint(
        caretX(clientX, clientY, eventType) + state.scrollX,
        clientY + state.scrollY,
      ),
    );
    if (!caretPosition) return;
    updateCaretSelection(
      state.resolveNodeId(caretPosition.nodeId),
      caretPosition.offset,
      eventType,
      event,
      targetEl,
      clientX,
      clientY,
    );
  } catch {}
}

function documentCharacterSet(label: unknown): string {
  if (typeof label !== "string" || label.length === 0) return "UTF-8";
  try {
    return ks_encoding_name(label) ?? "UTF-8";
  } catch {
    return "UTF-8";
  }
}

async function pumpPageTasksAsDriver(frameIntervalMs: unknown) {
  if (typeof frameIntervalMs !== "number") return pumpDuePageTasks();
  beginRafDriverTurn(frameIntervalMs);
  try {
    return await pumpDuePageTasks();
  } finally {
    endRafDriverTurn();
  }
}

function isButtonActivationAncestor(element: MouseTarget): boolean {
  const tagName = (element.tagName || "").toUpperCase();
  return (
    tagName === "BUTTON" ||
    tagName === "INPUT" ||
    tagName === "A" ||
    tagName === "SUMMARY" ||
    tagName === "LABEL"
  );
}

function buttonActivationNavigation(targetEl: MouseTarget): string | null {
  let activator: MouseTarget | null | undefined = targetEl;
  while (activator && activator !== state.document && !isButtonActivationAncestor(activator)) {
    activator = activator.parentNode;
  }
  if (!activator || activator === state.document) activator = targetEl;
  const tagName = (activator.tagName || "").toUpperCase();
  const typeAttr = ((activator.getAttribute && activator.getAttribute("type")) || "").toLowerCase();
  const isSubmit =
    (tagName === "BUTTON" && (typeAttr === "" || typeAttr === "submit")) ||
    (tagName === "INPUT" && (typeAttr === "submit" || typeAttr === "image"));
  const isReset = (tagName === "BUTTON" || tagName === "INPUT") && typeAttr === "reset";
  if (!(isSubmit || isReset) || activator.disabled) return null;
  const form = activator.form;
  if (!form) return null;
  if (isSubmit && typeof form.__ksRequestSubmit === "function") {
    const navUrl = form.__ksRequestSubmit(activator);
    return typeof navUrl === "string" && navUrl.length > 0 ? navUrl : null;
  }
  // Read off the form behind its proxy: a reset control named "reset" must not shadow reset().
  const behind = ksInternals.formBehindProxy?.(form) ?? form;
  if (isReset && typeof behind.reset === "function") behind.reset.call(form);
  return null;
}

function toggleDetailsFromSummary(targetEl: MouseTarget): void {
  let summary: MouseTarget | null | undefined = targetEl;
  while (
    summary &&
    summary !== state.document &&
    (summary.tagName || "").toUpperCase() !== "SUMMARY"
  ) {
    summary = summary.parentNode;
  }
  if (!summary || (summary.tagName || "").toUpperCase() !== "SUMMARY") return;
  const details = summary.parentNode;
  if (
    !details ||
    (details.tagName || "").toUpperCase() !== "DETAILS" ||
    !hasAttributeMethods(details)
  ) {
    return;
  }
  let firstSummary: MouseTarget | null = null;
  const kids = details.childNodes || [];
  for (let i = 0; i < kids.length; i++) {
    const child = kids[i];
    if (child && (child.tagName || "").toUpperCase() === "SUMMARY") {
      firstSummary = child;
      break;
    }
  }
  if (firstSummary !== summary) return;
  if (details.hasAttribute("open")) details.removeAttribute("open");
  else details.setAttribute("open", "");
  try {
    __ks_dispatchTrusted(
      details,
      new (shimEventCtor("Event"))("toggle", { bubbles: false, cancelable: false }),
    );
  } catch {}
}

type AnchorNavigation = { kind: "hash" | "navigate"; url: string; referrerPolicy?: string };

// A link can ask that its navigation name nobody (rel=noreferrer) or follow a policy of its own
// (referrerpolicy). The engine builds the Referer, so the click's reply carries what was asked.
function linkReferrerPolicy(anchor: { getAttribute?: (name: string) => string | null }): string {
  const attribute = (name: string): string => String(anchor.getAttribute?.(name) ?? "");
  const rel = attribute("rel").toLowerCase().split(/\s+/);
  if (rel.includes("noreferrer")) return "no-referrer";
  return attribute("referrerpolicy").trim().toLowerCase();
}

// Find a named `<iframe>` in the anchor's document matching a non-reserved
// `target` attribute, matching form submission's target lookup.
// https://html.spec.whatwg.org/multipage/document-sequences.html#the-rules-for-choosing-a-navigable
function findNamedTargetIframe(anchor: AttributeTarget, name: string): AttributeTarget | null {
  const ownerDoc: unknown = Reflect.get(anchor, "ownerDocument");
  const doc: unknown = ownerDoc && typeof ownerDoc === "object" ? ownerDoc : state.document;
  if (!doc || typeof doc !== "object") return null;
  const query: unknown = Reflect.get(doc, "querySelectorAll");
  if (typeof query !== "function") return null;
  const frames: unknown = Reflect.apply(query, doc, ["iframe"]);
  if (!frames || typeof frames !== "object" || !("length" in frames)) return null;
  const list = frames as ArrayLike<MouseTarget>;
  for (let i = 0; i < list.length; i++) {
    const frame = list[i];
    if (frame && hasAttributeMethods(frame) && frame.getAttribute?.("name") === name) return frame;
  }
  return null;
}

// A `download` anchor for a `blob:` or `data:` URL keeps the current document.
// Same-origin HTTP(S) downloads still navigate (attachment headers stay handled by the engine).
// https://html.spec.whatwg.org/multipage/links.html#downloading-resources
function isInlineDownloadAnchor(anchor: AttributeTarget, resolved: string): boolean {
  if (!anchor.hasAttribute("download")) return false;
  return resolved.startsWith("blob:") || resolved.startsWith("data:");
}

// A click follows a link only when it lands on the link or inside it (HTML's activation behavior
// runs on the event path), never on a nearby one.
function activateAnchorNavigation(
  targetEl: MouseTarget,
  clientX: number,
  clientY: number,
): AnchorNavigation | null {
  const anchor =
    findAnchorAncestor(targetEl) ||
    findAnchorUnderPoint(targetEl, clientX, clientY) ||
    findSvgAnchorAtPoint(targetEl, clientX, clientY);
  if (!anchor) return null;
  const rawHref = anchorHrefAttribute(anchor);
  if (typeof rawHref !== "string" || rawHref.length === 0) return null;
  try {
    const resolved = parseUrlForNode(
      anchor,
      rawHref,
      state.pageUrl || "https://kitesurf.local/",
    ).toString();
    if (hasAttributeMethods(anchor)) {
      if (isInlineDownloadAnchor(anchor, resolved)) return null;
      const targetName = String(anchor.getAttribute?.("target") ?? "").trim();
      const targetKeyword = targetName.toLowerCase();
      if (
        targetName &&
        targetKeyword !== "_self" &&
        targetKeyword !== "_parent" &&
        targetKeyword !== "_top" &&
        targetKeyword !== "_blank"
      ) {
        const targetFrame = findNamedTargetIframe(anchor, targetName);
        if (targetFrame) {
          targetFrame.setAttribute("src", resolved);
          return null;
        }
      }
    }
    const isHashOnly =
      resolved.includes("#") && resolved.split("#")[0] === state.pageUrl.split("#")[0];
    if (!isHashOnly) {
      return { kind: "navigate", url: resolved, referrerPolicy: linkReferrerPolicy(anchor) };
    }
    const previous = state.pageUrl;
    state.pageUrl = resolved;
    state.documentUrl = resolved;
    const win = state.window;
    if (win) {
      const stateForPopstate = win.history?.state ?? null;
      queuePageTask(() => {
        try {
          const event: unknown = new (shimEventCtor("HashChangeEvent"))("hashchange", {
            bubbles: false,
            cancelable: false,
            oldURL: previous,
            newURL: resolved,
          });
          __ks_dispatchTrusted(win, event);
        } catch {}
      });
      queuePageTask(() => {
        try {
          const event: unknown = new (shimEventCtor("PopStateEvent"))("popstate", {
            bubbles: false,
            cancelable: false,
            state: stateForPopstate,
          });
          __ks_dispatchTrusted(win, event);
        } catch {}
      });
    }
    scrollToFragment(resolved);
    return { kind: "hash", url: resolved };
  } catch {
    return null;
  }
}

type ControlInputType = Exclude<EditInputType, "insertParagraph">;

function dispatchBeforeInput(
  control: ShimElement,
  inputType: ControlInputType,
  data: string | null,
): boolean {
  try {
    return __ks_dispatchTrusted(
      control,
      editingEvent("InputEvent", "beforeinput", { cancelable: true, inputType, data }),
    );
  } catch {
    return true;
  }
}

function dispatchTextInput(control: ShimElement, data: string): boolean {
  try {
    return __ks_dispatchTrusted(
      control,
      editingEvent("TextEvent", "textInput", { cancelable: true, data }),
    );
  } catch {
    return true;
  }
}

function notifyControlValueMutation(
  control: ShimElement,
  cursor: number,
  inputType: ControlInputType,
  data: string | null,
): void {
  try {
    if (typeof control.__ksMarkUserEdited === "function") control.__ksMarkUserEdited();
  } catch {}
  try {
    if (typeof control.__ksCollapseSelectionTo === "function") {
      control.__ksCollapseSelectionTo(cursor);
    } else if (typeof control.setSelectionRange === "function") {
      control.setSelectionRange(cursor, cursor);
    }
  } catch {}
  try {
    __ks_dispatchTrusted(
      control,
      editingEvent("InputEvent", "input", { cancelable: false, inputType, data }),
    );
  } catch {}
}

const NON_TEXT_INPUT_TYPES = new Set([
  "button",
  "checkbox",
  "color",
  "file",
  "hidden",
  "image",
  "radio",
  "range",
  "reset",
  "submit",
]);

function isTextEntryControl(element: ShimElement | null | undefined): element is ShimElement {
  if (!element || (element.tagName !== "INPUT" && element.tagName !== "TEXTAREA")) return false;
  if (element.tagName === "INPUT" && NON_TEXT_INPUT_TYPES.has(String(element.type || ""))) {
    return false;
  }
  return !element.hasAttribute?.("readonly") && !element.hasAttribute?.("disabled");
}

// Chrome enters line breaks and tabs as text, while other control characters a key may carry
// (Backspace's "\b", Escape's "\x1b") insert nothing.
function isEnterableText(text: string): boolean {
  const TAB = 0x09;
  const LINE_FEED = 0x0a;
  const CARRIAGE_RETURN = 0x0d;
  const SPACE = 0x20;
  const DELETE = 0x7f;
  for (let i = 0; i < text.length; i++) {
    const unit = text.charCodeAt(i);
    if (unit === TAB || unit === LINE_FEED || unit === CARRIAGE_RETURN) continue;
    if (unit < SPACE || unit === DELETE) return false;
  }
  return text.length > 0;
}

function isLineBreakKeyText(text: string): boolean {
  return text === "\r" || text === "\n";
}

function normalizeLineBreaks(text: string): string {
  return text.replace(/\r\n?/g, "\n");
}

// A single-line field holds no line break: Chrome drops trailing ones and turns the others into
// spaces, so multi-line text pasted into a search box keeps its words apart.
function singleLineText(text: string): string {
  let end = text.length;
  while (end > 0 && (text[end - 1] === "\n" || text[end - 1] === "\r")) end--;
  return text.slice(0, end).replace(/\r\n?|\n/g, " ");
}

function controlSelection(control: ShimElement, value: string): { start: number; end: number } {
  const rawStart =
    typeof control.selectionStart === "number" ? control.selectionStart : value.length;
  const rawEnd = typeof control.selectionEnd === "number" ? control.selectionEnd : rawStart;
  const start = Math.max(0, Math.min(rawStart, value.length));
  return { start, end: Math.max(start, Math.min(rawEnd, value.length)) };
}

function hasSelectedText(control: ShimElement): boolean {
  const { start, end } = controlSelection(control, getValueRawOnControl(control));
  return start !== end;
}

// Chrome's order is a cancelable beforeinput and textInput, then the edit and its input event.
// Enter in a single-line field fires beforeinput alone; it is implicit submission's key there.
function insertIntoTextControl(control: ShimElement, rawText: string, lineBreak: boolean): boolean {
  const multiline = control.tagName === "TEXTAREA";
  const inputType = lineBreak ? "insertLineBreak" : "insertText";
  // The events name the text that lands, not the text that was sent: a page that mirrors
  // textInput's data would otherwise drift from the field. Text that lands nowhere fires none.
  const text = lineBreak
    ? "\n"
    : multiline
      ? normalizeLineBreaks(rawText)
      : singleLineText(rawText);
  if (!text && !hasSelectedText(control)) return true;
  if (!dispatchBeforeInput(control, inputType, lineBreak ? null : text)) return false;
  if (lineBreak && !multiline) return true;
  if (!dispatchTextInput(control, text)) return false;
  const oldValue = getValueRawOnControl(control);
  const { start, end } = controlSelection(control, oldValue);
  if (!text && start === end) return true;
  setValueRawOnControl(control, oldValue.slice(0, start) + text + oldValue.slice(end));
  notifyControlValueMutation(control, start + text.length, inputType, lineBreak ? null : text);
  return true;
}

// What a Backspace or Delete removes: the selection, else the character beside the caret, which
// is two code units for a surrogate pair. Empty at the edge of the field.
function deletionRange(control: ShimElement, forward: boolean): [string, number, number] {
  const oldValue = getValueRawOnControl(control);
  const { start, end } = controlSelection(control, oldValue);
  const HIGH_SURROGATE_START_CODE_UNIT = 0xd800;
  const HIGH_SURROGATE_END_CODE_UNIT = 0xdbff;
  const LOW_SURROGATE_START_CODE_UNIT = 0xdc00;
  const LOW_SURROGATE_END_CODE_UNIT = 0xdfff;
  const isHighSurrogate = (unit: number) =>
    unit >= HIGH_SURROGATE_START_CODE_UNIT && unit <= HIGH_SURROGATE_END_CODE_UNIT;
  const isLowSurrogate = (unit: number) =>
    unit >= LOW_SURROGATE_START_CODE_UNIT && unit <= LOW_SURROGATE_END_CODE_UNIT;
  let deleteStart = start;
  let deleteEnd = end;
  if (start === end && !forward && start > 0) {
    const previous = start - 1;
    deleteStart =
      previous > 0 &&
      isLowSurrogate(oldValue.charCodeAt(previous)) &&
      isHighSurrogate(oldValue.charCodeAt(previous - 1))
        ? previous - 1
        : previous;
  } else if (start === end && forward && start < oldValue.length) {
    const next = start + 1;
    deleteEnd =
      isHighSurrogate(oldValue.charCodeAt(start)) &&
      next < oldValue.length &&
      isLowSurrogate(oldValue.charCodeAt(next))
        ? next + 1
        : next;
  }
  return [oldValue, deleteStart, deleteEnd];
}

// A key with nothing to delete fires nothing, so beforeinput never goes without its input. The
// range is read again after beforeinput, whose handlers may have moved the caret.
function deleteInTextControl(control: ShimElement, forward: boolean): void {
  const inputType = forward ? "deleteContentForward" : "deleteContentBackward";
  const [, startBefore, endBefore] = deletionRange(control, forward);
  if (startBefore === endBefore) return;
  if (!dispatchBeforeInput(control, inputType, null)) return;
  const [oldValue, deleteStart, deleteEnd] = deletionRange(control, forward);
  if (deleteStart === deleteEnd) return;
  setValueRawOnControl(control, oldValue.slice(0, deleteStart) + oldValue.slice(deleteEnd));
  notifyControlValueMutation(control, deleteStart, inputType, null);
}

// A field inside an editable region inherits isContentEditable, but text typed into it is its
// value: asked for a host first, the region took the text and Enter broke its paragraph.
function typingHostOf(focused: ShimElement | null): ShimElement | null {
  if (focused && (focused.tagName === "INPUT" || focused.tagName === "TEXTAREA")) return null;
  return editingHostOf(focused);
}

// Chrome enters a key's text, and runs Enter's implicit submission, as keypress's default action;
// cancelling Enter's beforeinput in a text field stops the submission too.
function enterKeyText(focused: ShimElement | null, text: string, shiftKey: boolean): string | null {
  const editHost = typingHostOf(focused);
  if (editHost) {
    if (isLineBreakKeyText(text)) {
      editContentEditable(
        editHost,
        shiftKey ? "insertLineBreak" : "insertParagraph",
        null,
        __ks_dispatchTrusted,
      );
    } else if (isEnterableText(text)) {
      editContentEditable(editHost, "insertText", normalizeLineBreaks(text), __ks_dispatchTrusted);
    }
    return null;
  }
  if (!focused) return null;
  if (!isLineBreakKeyText(text)) {
    if (isTextEntryControl(focused) && isEnterableText(text)) {
      insertIntoTextControl(focused, text, false);
    }
    return null;
  }
  if (isTextEntryControl(focused) && !insertIntoTextControl(focused, text, true)) return null;
  if (focused.tagName !== "INPUT") return null;
  dispatchEnterChange(focused);
  return submitFormOnEnter(focused);
}

// A keypress's keyCode and charCode are the code of the character it enters, which for a letter
// is not the keydown's virtual key code (97 for "a", not 65).
function keypressInit(init: KeyEventInit): KeyEventInit & { charCode?: number; composed: true } {
  const charCode = init?.text ? init.text.codePointAt(0) : undefined;
  return charCode === undefined
    ? { ...init, composed: true }
    : { ...init, composed: true, charCode, keyCode: charCode };
}

// Input.insertText commits text as an IME does, with no key events, so a line break in it is
// text and never an Enter that submits a form.
function insertTextAtFocus(text: string): void {
  if (!isEnterableText(text)) return;
  const focused = state.getActiveElement();
  const editHost = typingHostOf(focused);
  if (editHost) {
    editContentEditable(editHost, "insertText", normalizeLineBreaks(text), __ks_dispatchTrusted);
  } else if (isTextEntryControl(focused)) {
    insertIntoTextControl(focused, text, false);
  }
}

function findDefaultSubmitButton(form: NonNullable<ShimElement["form"]>): ShimElement | null {
  let defaultButton: ShimElement | null = null;
  const elements = (ksInternals.formBehindProxy?.(form) ?? form).elements;
  for (let i = 0; i < elements.length; i++) {
    const element = elements[i];
    const type = ((element.getAttribute && element.getAttribute("type")) || "").toLowerCase();
    if (element.tagName === "BUTTON" && (type === "" || type === "submit")) {
      defaultButton = element;
      break;
    }
    if (element.tagName === "INPUT" && (type === "submit" || type === "image")) {
      defaultButton = element;
      break;
    }
  }
  return defaultButton;
}

// HTML's "fields that block implicit submission": a form with no submit button and more than
// one of them ignores Enter, so a half-filled form that script submits is not posted early.
const IMPLICIT_SUBMISSION_BLOCKERS = new Set([
  "date",
  "datetime-local",
  "email",
  "month",
  "number",
  "password",
  "search",
  "tel",
  "text",
  "time",
  "url",
  "week",
]);

function countImplicitSubmissionBlockers(form: NonNullable<ShimElement["form"]>): number {
  let count = 0;
  const elements = (ksInternals.formBehindProxy?.(form) ?? form).elements;
  for (let i = 0; i < elements.length; i++) {
    const element = elements[i];
    if (element.tagName !== "INPUT") continue;
    if (IMPLICIT_SUBMISSION_BLOCKERS.has(String(element.type || "").toLowerCase())) count++;
  }
  return count;
}

// blitz marks an element :disabled from its own attribute alone, so a control that a disabled
// fieldset disables has to be found by asking for the fieldset.
function isDisabledControl(element: ShimElement): boolean {
  if (element.hasAttribute?.("disabled")) return true;
  try {
    return element.closest?.(":disabled") === element || !!element.closest?.("fieldset[disabled]");
  } catch {
    return false;
  }
}

// Implicit submission fires a click at the default button, so the page's click handlers see it
// and may cancel it, and only the button's activation submits, with it as the submitter.
function clickDefaultButton(button: ShimElement): string | null {
  if (isDisabledControl(button)) return null;
  const click = new (shimEventCtor("PointerEvent"))("click", {
    bubbles: true,
    cancelable: true,
    composed: true,
    detail: 0,
    pointerId: -1,
    pointerType: "",
  });
  if (!__ks_dispatchTrusted(button, click)) return null;
  return buttonActivationNavigation(button);
}

function submitFormOnEnter(focused: ShimElement): string | null {
  try {
    const typeAttr = ((focused.getAttribute && focused.getAttribute("type")) || "").toLowerCase();
    const skipImplicit =
      typeAttr === "button" ||
      typeAttr === "submit" ||
      typeAttr === "reset" ||
      typeAttr === "checkbox" ||
      typeAttr === "radio" ||
      typeAttr === "file" ||
      typeAttr === "image";
    if (skipImplicit) return null;
    const form = focused.form;
    if (!form || typeof form.__ksRequestSubmit !== "function") return null;
    const defaultButton = findDefaultSubmitButton(form);
    if (defaultButton) return clickDefaultButton(defaultButton);
    if (countImplicitSubmissionBlockers(form) > 1) return null;
    const navUrl = form.__ksRequestSubmit(null);
    return typeof navUrl === "string" && navUrl.length > 0 ? navUrl : null;
  } catch (err) {
    console.error("[kitesurf] implicit submit failed", err);
    return null;
  }
}

function dispatchEnterChange(focused: ShimElement): void {
  try {
    __ks_commitTextChange?.(focused);
  } catch {}
}

// Keyboard option selection (arrows, Home/End, and printable typeahead) for a
// focused `<select>` element per HTML §4.10.7.
// https://html.spec.whatwg.org/multipage/form-elements.html#the-select-element
function handleSelectKeyDown(
  select: ShimElement,
  init: KeyEventInit,
  keyboardEventConstructor: BuildDocumentResult["Event"] | BuildDocumentResult["KeyboardEvent"],
): void {
  if (init.ctrlKey || init.metaKey || init.altKey) return;
  if (Reflect.get(select, "disabled") === true) return;
  const options: unknown = Reflect.get(select, "options");
  if (!options || typeof options !== "object") return;
  const rawLength: unknown = Reflect.get(options, "length");
  const length = typeof rawLength === "number" ? rawLength : 0;
  if (length === 0) return;

  const isEnabled = (idx: number): boolean => {
    const opt: unknown = Reflect.get(options, idx);
    if (!opt || typeof opt !== "object") return false;
    if (Reflect.get(opt, "disabled") === true) return false;
    const parent: unknown = Reflect.get(opt, "parentElement");
    if (
      parent &&
      typeof parent === "object" &&
      Reflect.get(parent, "tagName") === "OPTGROUP" &&
      Reflect.get(parent, "disabled") === true
    ) {
      return false;
    }
    return true;
  };

  const rawIndex: unknown = Reflect.get(select, "selectedIndex");
  const current = typeof rawIndex === "number" ? rawIndex : -1;
  const key = typeof init.key === "string" ? init.key : "";
  const text = typeof init.text === "string" ? init.text : "";
  let nextIndex = -1;

  if (key === "ArrowDown" || key === "ArrowRight") {
    for (let i = current + 1; i < length; i++) {
      if (isEnabled(i)) {
        nextIndex = i;
        break;
      }
    }
  } else if (key === "ArrowUp" || key === "ArrowLeft") {
    for (let i = current - 1; i >= 0; i--) {
      if (isEnabled(i)) {
        nextIndex = i;
        break;
      }
    }
  } else if (key === "Home") {
    for (let i = 0; i < length; i++) {
      if (isEnabled(i)) {
        nextIndex = i;
        break;
      }
    }
  } else if (key === "End") {
    for (let i = length - 1; i >= 0; i--) {
      if (isEnabled(i)) {
        nextIndex = i;
        break;
      }
    }
  } else {
    const typed = text.length === 1 ? text : key.length === 1 ? key : "";
    const ASCII_SPACE = 0x20;
    const ASCII_DELETE = 0x7f;
    const typedCode = typed ? typed.charCodeAt(0) : 0;
    if (typed && typedCode > ASCII_SPACE && typedCode !== ASCII_DELETE) {
      const needle = typed.toLowerCase();
      for (let offset = 1; offset <= length; offset++) {
        const idx = (Math.max(current, -1) + offset) % length;
        if (!isEnabled(idx)) continue;
        const opt: unknown = Reflect.get(options, idx);
        const label =
          opt && typeof opt === "object" ? String(Reflect.get(opt, "textContent") ?? "") : "";
        if (label.trim().toLowerCase().startsWith(needle)) {
          nextIndex = idx;
          break;
        }
      }
    }
  }

  if (nextIndex === -1 || nextIndex === current) return;
  Reflect.set(select, "selectedIndex", nextIndex);
  const EventCtor = ksEventCtors.Event || keyboardEventConstructor;
  try {
    __ks_dispatchTrusted(select, new EventCtor("input", { bubbles: true, composed: true }));
    __ks_dispatchTrusted(select, new EventCtor("change", { bubbles: true, cancelable: false }));
  } catch {}
}

function readFormControlAttribute(element: ShimElement, name: string): unknown {
  const getAttribute: unknown = Reflect.get(element, "getAttribute");
  if (typeof getAttribute !== "function") {
    throw new TypeError("element.getAttribute is not a function");
  }
  return Reflect.apply(getAttribute, element, [name]);
}

function collectFormControlState(
  id: number,
  values: Array<[number, string]>,
  checked: Array<[number, boolean]>,
  selected: Array<[number, boolean]>,
): boolean {
  let element: ShimElement | null = null;
  try {
    element = state.resolveNodeId ? state.resolveNodeId(id) : null;
  } catch {
    return false;
  }
  if (!element) return false;
  const tagName = String(Reflect.get(element, "localName") || "").toLowerCase();
  if (tagName === "input") {
    const inputType = String(readFormControlAttribute(element, "type") || "text").toLowerCase();
    if (inputType === "checkbox" || inputType === "radio") {
      try {
        checked.push([id, !!Reflect.get(element, "checked")]);
      } catch {
        return false;
      }
      return true;
    }
  }
  let complete = true;
  if (tagName === "select") {
    try {
      const options: unknown = Reflect.get(element, "options");
      if (!isObjectRecord(options)) throw new TypeError("Select options are unavailable");
      const length: unknown = Reflect.get(options, "length");
      for (let index = 0; index < Number(length); index++) {
        const option: unknown = Reflect.get(options, String(index));
        if (!isObjectRecord(option) || typeof option._id !== "number") continue;
        selected.push([option._id, !!option.selected]);
      }
    } catch {
      complete = false;
    }
  }
  try {
    values.push([id, String(Reflect.get(element, "value") ?? "")]);
  } catch {
    complete = false;
  }
  return complete;
}

function stylesheetHref(attributes: unknown[]): string | null {
  let rel = "";
  let href = "";
  for (let index = 0; index + 1 < attributes.length; index += 2) {
    const name = String(attributes[index] ?? "").toLowerCase();
    const value = String(attributes[index + 1] ?? "");
    if (name === "rel") rel = value;
    else if (name === "href") href = value;
  }
  const tokens = rel.split(/\s+/).map((token) => token.toLowerCase());
  if (!tokens.includes("stylesheet") || tokens.includes("alternate") || !href) return null;
  return href;
}

function attributesFromNodeInfo(info: unknown): unknown[] | undefined {
  if (!isObjectRecord(info)) return undefined;
  return isUnknownArray(info.attributes) ? info.attributes : undefined;
}

// Incremental invalidation keeps a cached handle current; a full restyle here would redo the
// whole document's style and layout on every frame or hit test after any DOM change.
function prepareCachedPaint(paint: DomHandle, fresh: boolean): void {
  if (fresh) return;
  try {
    if (typeof paint.resolveLayout === "function") paint.resolveLayout();
  } catch {}
}

async function runPreNavBucket(
  bundleExec: string[],
  scriptStartedAt: number,
  nowMs: () => number,
): Promise<void> {
  try {
    const mod = await import("./__ks_user_pre_nav.js");
    const run = (mod && mod.default && mod.default.run) || mod.run;
    if (typeof run !== "function") {
      bundleExec.push("pre-nav:no-run-export");
      console.error("[kitesurf] pre-nav bucket: no run() export", Object.keys(mod || {}));
      return;
    }
    await run();
    bundleExec.push("pre-nav:run-ok(ms=" + Math.round(nowMs() - scriptStartedAt) + ")");
  } catch (error) {
    const PRE_NAV_ERROR_DETAIL_CHARS = 200;
    const detail = classicBucketErrorDetail(error);
    bundleExec.push("pre-nav:threw(" + detail.slice(0, PRE_NAV_ERROR_DETAIL_CHARS) + ")");
    pushException(error, {
      scriptId: "bundle:pre-nav",
      url: "/__ks_user_pre_nav.js",
      text: "Uncaught",
    });
    console.error("[kitesurf] pre-nav bucket threw: " + detail);
  }
}

async function runClassicRegularBucket(
  bundleExec: string[],
  scriptStartedAt: number,
  nowMs: () => number,
) {
  try {
    const mod = await import("./__ks_user_classic_regular.js");
    bundleExec.push(
      "classic:imported(keys=" +
        JSON.stringify(Object.keys(mod || {})) +
        ",defaultKeys=" +
        JSON.stringify(Object.keys((mod && mod.default) || {})) +
        ")",
    );
    const run = (mod && mod.default && mod.default.run) || mod.run;
    if (typeof run !== "function") {
      bundleExec.push("classic:no-run-export");
      console.error("[kitesurf] classic regular bucket: no run() export", Object.keys(mod || {}));
      return;
    }
    if (startupCdpDebug) {
      const CLASSIC_RUN_SOURCE_PREVIEW_CHARS = 80;
      bundleExec.push(
        "classic:run-fn(toString=" +
          JSON.stringify(
            String(run).slice(0, CLASSIC_RUN_SOURCE_PREVIEW_CHARS).replace(/\n/g, "\\n"),
          ) +
          ")",
      );
    }
    bundleExec.push("classic:run-call");
    await run();
    if (!startupCdpDebug) {
      bundleExec.push("classic:run-ok(ms=" + Math.round(nowMs() - scriptStartedAt) + ")");
      return;
    }
    const diag: Partial<BundleDiag> = getInternalState().bundleDiag || {};
    const entered = !!diag.entered;
    const exited = !!diag.exited;
    const bodyChars = diag.bodyChars;
    bundleExec.push(
      "classic:run-ok(ms=" +
        Math.round(nowMs() - scriptStartedAt) +
        ",entered=" +
        entered +
        ",exited=" +
        exited +
        ",bodyChars=" +
        bodyChars +
        ")",
    );
    try {
      const entryDom = diag.entryDom;
      const exitDom = diag.exitDom;
      bundleExec.push("classic:entryDom(" + JSON.stringify(entryDom) + ")");
      bundleExec.push("classic:exitDom(" + JSON.stringify(exitDom) + ")");
    } catch (error) {
      bundleExec.push("classic:dom-snap-err(" + String(error) + ")");
    }
  } catch (error) {
    const CLASSIC_BUCKET_ERROR_DETAIL_CHARS = 200;
    const detail = classicBucketErrorDetail(error);
    bundleExec.push("classic:threw(" + detail.slice(0, CLASSIC_BUCKET_ERROR_DETAIL_CHARS) + ")");
    pushException(error, {
      scriptId: "bundle:classic-regular",
      url: "/__ks_user_classic_regular.js",
      text: "Uncaught",
    });
    console.error("[kitesurf] classic regular bucket threw: " + detail);
  }
}

// Collection runs between page tasks, and later epochs are paced by the measured
// cost so cycle collection stays near 1% of isolate CPU time.
const CYCLE_COLLECT_INTERVAL_MS = 2000;
const CYCLE_COLLECT_COST_FACTOR = 100;
let cycleCollectorStarted = false;

function startCycleCollector(): void {
  if (cycleCollectorStarted) return;
  cycleCollectorStarted = true;
  const tick = (): void => {
    let costMs = 0;
    try {
      costMs = ks_cycle_collect(true);
    } catch (err) {
      console.error({
        event: "cycle_collector_failed",
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
        intervalMs: CYCLE_COLLECT_INTERVAL_MS,
        cycleStats: cycleCollectStatsForLog(),
      });
    }
    nativeSetTimeout(tick, Math.max(CYCLE_COLLECT_INTERVAL_MS, costMs * CYCLE_COLLECT_COST_FACTOR));
  };
  nativeSetTimeout(tick, CYCLE_COLLECT_INTERVAL_MS);
}

function cycleCollectStatsForLog(): unknown {
  try {
    const stats: unknown = JSON.parse(ks_cycle_stats());
    return stats;
  } catch {
    return null;
  }
}

const EMPTY_DOCUMENT = "<html><head></head><body></body></html>";

/** The navigate source: the engine's, or an empty-scan UTF-8 source for raw strings. */
function navigateSourceFor(html: string | NavigateSource): NavigateSource {
  if (typeof html === "object" && html !== null) {
    // An empty source is the unparsed blank document; parse the canonical empty tree so it
    // still has html, head and body.
    return html.utf8.byteLength > 0 ? html : navigateSourceFromScan(EMPTY_DOCUMENT);
  }
  return navigateSourceFromScan(
    typeof html === "string" && html.length > 0 ? html : EMPTY_DOCUMENT,
  );
}

/** Logs the shape of the navigate input, not the page, under startup CDP debug. */
function logNavigateInput(source: NavigateSource, url: string): void {
  const NAVIGATE_HTML_PREVIEW_BYTES = 200;
  try {
    console.log(
      "[kitesurf-debug] PageScript.navigate() called",
      JSON.stringify({
        url,
        htmlBytes: source.utf8.byteLength,
        htmlPreview: new TextDecoder().decode(source.utf8.subarray(0, NAVIGATE_HTML_PREVIEW_BYTES)),
        startupScriptCount: startupInputSnapshot?.scriptDescriptorCount,
        startupSample: startupInputSnapshot?.scriptDescriptorSample,
        startupHasClassicRegular: startupHasClassicRegular,
      }),
    );
  } catch {}
}

// The engine prefetches external scripts before the page parses, and the startup probe carries
// the descriptors it baked. Both feed the page's Resource Timing entries so a script the page
// can see in the DOM is also visible through performance.getEntriesByType("resource").
function startupResourceTimings(pageUrl: string): ResourceTimingSeed[] {
  let base = pageUrl;
  const documentBase = state.document?.baseURI;
  if (typeof documentBase === "string" && documentBase.length > 0) base = documentBase;
  const seeds: ResourceTimingSeed[] = [];
  const seen = new Set<string>();
  const add = (value: unknown): void => {
    if (typeof value !== "string" || value.length === 0) return;
    let resolved: string;
    try {
      resolved = base ? new URL(value, base).toString() : new URL(value).toString();
    } catch {
      return;
    }
    if (seen.has(resolved)) return;
    seen.add(resolved);
    seeds.push({ name: resolved, initiatorType: "script" });
  };
  for (const descriptor of startupScriptDescriptors) {
    if (descriptor === null || typeof descriptor !== "object") continue;
    // Resolve the author's src against the document base rather than the engine's rewritten
    // resolvedSrc, which can name a baked registry file or the internal data origin.
    add(descriptor.src);
  }
  return seeds;
}

export class PageScript extends WorkerEntrypoint implements PageScriptSession {
  async fetch(_req: Request) {
    return new Response("PageScript", { status: 404 });
  }

  async navigate(
    html: string | NavigateSource,
    url: string,
    navigateOptions?: NavigateOptions,
  ): Promise<NavigateSummary> {
    state.navigateStarted = true;
    startCycleCollector();
    const safeUrl = typeof url === "string" ? url : "about:blank";
    // An unparsed blank document, such as the initial about:blank or an empty response body, is
    // no-quirks even though it has no doctype.
    const blankDocument =
      (typeof html === "string" ? html.length === 0 : !html || html.utf8.byteLength === 0) ||
      safeUrl === "about:blank" ||
      safeUrl === "";
    let source: NavigateSource | null = navigateSourceFor(html);
    if (startupCdpDebug) logNavigateInput(source, safeUrl);
    const initialCookies =
      navigateOptions && typeof navigateOptions.cookies === "string" ? navigateOptions.cookies : "";
    if (navigateOptions && typeof navigateOptions.connectionId === "string") {
      state.connectionId = navigateOptions.connectionId;
    }
    if (navigateOptions && typeof navigateOptions.mainFrameId === "string") {
      state.mainFrameId = navigateOptions.mainFrameId;
    }
    if (navigateOptions && typeof navigateOptions.cookieKey === "string") {
      state.cookieKey = navigateOptions.cookieKey;
    }
    if (navigateOptions && Array.isArray(navigateOptions.localStorage)) {
      state.localStorageSeed = navigateOptions.localStorage;
    }
    if (navigateOptions && Array.isArray(navigateOptions.sessionStorage)) {
      state.sessionStorageSeed = navigateOptions.sessionStorage;
    }

    if (navigateOptions && Array.isArray(navigateOptions.bindingNames)) {
      this.installBindings(navigateOptions.bindingNames);
    }

    const nowMs =
      typeof performance !== "undefined" && performance.now
        ? () => performance.now()
        : () => Date.now();
    const phases = {};

    const isTraced = !!(navigateOptions && navigateOptions.traced === true);
    awaitingIframeInstalls =
      (navigateOptions as { expectIframeInstalls?: boolean } | undefined)?.expectIframeInstalls ===
      true;
    try {
      set_ks_tracing(isTraced);
    } catch {}
    try {
      armKsOtel(isTraced);
    } catch {}
    try {
      armSpanSink(this, isTraced);
    } catch {}
    const emitNavigateDiagnostic = (event, operation, extra?) => {
      if (!isTraced) return;
      try {
        sendUpstreamEvent({
          event: "kitesurf.diag",
          params: {
            ev: event,
            op: operation,
            t: nowMs(),
            ...(extra || {}),
          },
        });
      } catch {}
    };

    const bundleExec: string[] = [];
    let phaseStartedAt = nowMs();
    const markPhase = (name) => {
      const phaseEndedAt = nowMs();
      phases[name] = +(phaseEndedAt - phaseStartedAt).toFixed(3);
      phaseStartedAt = phaseEndedAt;
    };

    emitNavigateDiagnostic("start", "teardown");

    dispatchWindowUnload();
    setModulePreloadPins(navigateOptions?.modulePreloadPins ?? []);

    if (state.dom) {
      try {
        state.dom.free();
      } catch {}
      // Null it now: the next document arrives after an await, and a reader in that window would
      // otherwise see a freed handle that still compares equal to itself.
      state.dom = null;
    }
    state.pageUrl = safeUrl;
    state.documentUrl = safeUrl;
    // The engine carries the effective sandbox restrictions for this committed document. A
    // missing set on a main frame grants every capability.
    state.sandbox = navigateOptions?.sandbox ?? SANDBOX_ALLOW_ALL;
    state.scriptExecutionDisabled = navigateOptions?.scriptExecutionDisabled === true;
    state.documentOrigin = state.sandbox.sameOrigin ? pageOriginFromUrl(safeUrl) : "";
    state.ancestorOrigins = navigateOptions?.ancestorOrigins ?? [];
    state.opaqueOriginId = crypto.randomUUID();
    // Every navigation resets the gate's cache, including one to the same URL.
    setNavigationScriptPolicy(navigateOptions?.scriptPolicy);
    state.currentMediaType = "screen";

    emitNavigateDiagnostic("end", "teardown");
    markPhase("teardownMs");

    try {
      setDimsOnlyImages(true);
    } catch {}
    if (navigateOptions && typeof navigateOptions.darkColorScheme === "boolean") {
      try {
        setDarkColorScheme(navigateOptions.darkColorScheme);
      } catch {}
      state.darkColorScheme = navigateOptions.darkColorScheme;
    }
    if (
      navigateOptions &&
      typeof navigateOptions.ttyUaCss === "number" &&
      navigateOptions.ttyUaCss > 0
    ) {
      forceMonoFace();
    }
    if (startupPixelFree) {
      try {
        setPixelFreeSession(true);
      } catch {}
    }
    emitNavigateDiagnostic("start", "fonts");
    if (fontDeferActive()) {
      startFontPrefetch(source.fonts);
    } else {
      await ensureFontsRegistered(source.fonts);
    }
    emitNavigateDiagnostic("end", "fonts");
    markPhase("fontsMs");

    if (
      navigateOptions &&
      typeof navigateOptions.ttyUaCss === "number" &&
      navigateOptions.ttyUaCss > 0 &&
      typeof navigateOptions.ttyCss === "string" &&
      navigateOptions.ttyCss.length > 0
    ) {
      try {
        const DEFAULT_TTY_CELL_WIDTH_PX = 8;
        const DEFAULT_TTY_CELL_HEIGHT_PX = 17;
        const cellWidth =
          typeof navigateOptions.ttyCellW === "number" && navigateOptions.ttyCellW > 0
            ? navigateOptions.ttyCellW
            : DEFAULT_TTY_CELL_WIDTH_PX;
        const cellHeight =
          typeof navigateOptions.ttyCellH === "number" && navigateOptions.ttyCellH > 0
            ? navigateOptions.ttyCellH
            : DEFAULT_TTY_CELL_HEIGHT_PX;
        ksInternals.ttyCellWidth = cellWidth;
        ksInternals.ttyCellHeight = cellHeight;
        const ratio = monoAdvancePerEm();
        if (ratio > 0) {
          const fontPx = cellWidth / ratio;
          setTtyUaCss(navigateOptions.ttyCss.replace(/\{\{FONT_PX\}\}/g, String(fontPx)));
          setTtyCellGrid(cellWidth, cellHeight);
          console.log(
            `[kitesurf-tty] sheet installed: cell=${cellWidth}x${cellHeight} ` +
              `advance/em=${ratio.toFixed(4)} font-size=${fontPx.toFixed(3)}px`,
          );
        } else {
          setTtyCellGrid(0, 0);
          console.warn("[kitesurf-tty] no mono face registered; sheet NOT installed");
        }
      } catch (e) {
        console.warn("[kitesurf-tty] sheet install failed:", String(e));
      }
    } else if (
      navigateOptions &&
      typeof navigateOptions.ttyCss === "string" &&
      navigateOptions.ttyCss.length > 0
    ) {
      setTtyUaCss(navigateOptions.ttyCss);
    }
    emitNavigateDiagnostic("start", "parse");

    const sourceDoctype = source.doctype;
    const docContentType = mediaTypeEssence(navigateOptions?.contentType) || "text/html";
    const doctypeInfo = leadingDoctypeInfo(source, docContentType);
    // XML/XHTML is always no-quirks. So is an unparsed blank document, which has no doctype to
    // inspect; a parsed HTML document without one is quirks.
    const compatMode: "CSS1Compat" | "BackCompat" =
      blankDocument || docContentType !== "text/html" || doctypeInfo !== null
        ? "CSS1Compat"
        : "BackCompat";
    const marker = sourceDoctype
      ? `__kitesurf_doctype_${Math.random().toString(36).slice(2)}__`
      : null;
    const initialViewportW =
      navigateOptions &&
      typeof navigateOptions.viewportWidth === "number" &&
      navigateOptions.viewportWidth > 0
        ? Math.floor(navigateOptions.viewportWidth)
        : undefined;
    const initialViewportH =
      navigateOptions &&
      typeof navigateOptions.viewportHeight === "number" &&
      navigateOptions.viewportHeight > 0
        ? Math.floor(navigateOptions.viewportHeight)
        : undefined;
    const navigateDom = DomHandle.scriptedUtf8(
      source.utf8,
      sourceDoctype?.utf8End ?? 0,
      marker ? `<!--${marker}-->` : "",
      safeUrl,
      initialViewportW,
      initialViewportH,
    );
    const hasScriptObservers = startupScriptDescriptors.length > 0 || source.eventHandlerAttributes;
    // Free the source before scripts and first layout so it does not count against the isolate
    // limit at the Wasm peak.
    releaseNavigateSource(source);
    html = "";
    source = null;
    state.dom = navigateDom;
    noteNavigateText(navigateDom);
    state.sourceDoctype =
      sourceDoctype && marker ? { markup: unsharedString(sourceDoctype.markup), marker } : null;
    if (
      navigateOptions &&
      typeof navigateOptions.viewportWidth === "number" &&
      typeof navigateOptions.viewportHeight === "number"
    ) {
      const deviceWidth = Math.max(1, Math.floor(navigateOptions.viewportWidth));
      const deviceHeight = Math.max(1, Math.floor(navigateOptions.viewportHeight));
      const { width: viewportWidth, height: viewportHeight } = resolveLayoutViewport(
        state.dom,
        deviceWidth,
        deviceHeight,
        navigateOptions.viewportMobile === true,
      );
      state.paintViewportW = viewportWidth;
      state.paintViewportH = viewportHeight;
      try {
        const internalState = getInternalState();
        internalState.viewportW = viewportWidth;
        internalState.viewportH = viewportHeight;
      } catch {}
      try {
        state.dom.setViewport(viewportWidth, viewportHeight);
      } catch {}
    }
    ksInternals.domDebug = state.dom;
    state.scrollX = 0;
    state.scrollY = 0;
    invalidatePaintDom();
    emitNavigateDiagnostic("end", "parse");
    markPhase("parseMs");
    emitNavigateDiagnostic("start", "shim");

    installNativeToString();
    const built = ksSpan("dom.build_document", null, () =>
      buildDocument(navigateDom, {
        pageUrl: safeUrl,
        initialCookieString: state.sandbox.sameOrigin ? initialCookies : "",
        opaqueOrigin: !state.sandbox.sameOrigin,
        formsAllowed: state.sandbox.forms,
        topNavigationAllowed: state.sandbox.topNavigation,
        doctypeMarker: marker,
        contentType: docContentType,
        compatMode,
        doctypeInfo,
        userAgent: startupUserAgent,
        referrer: startupReferrer,
        canonicalizeInlineStyle: (css: string) => {
          try {
            return ks_parse_inline_style(css);
          } catch {
            return [];
          }
        },
        parseTypedStyleValue: (property: string, cssText: string) => {
          try {
            return ks_parse_typed_style_value(property, cssText);
          } catch {
            return null;
          }
        },
        parseTypedNumericValue: (cssText: string) => {
          try {
            return ks_parse_typed_numeric_value(cssText);
          } catch {
            return null;
          }
        },
        parseCounterStyleRule: (css: string, field: string, value: string) => {
          try {
            return ks_counter_style_rule(css, field, value);
          } catch {
            return null;
          }
        },
        serializeInlineStyle: (css: string) => {
          try {
            return ks_serialize_inline_style(css);
          } catch {
            return "";
          }
        },
        getInlinePropertyValue: (css: string, property: string) => {
          try {
            return ks_get_property_value(css, property);
          } catch {
            return "";
          }
        },
        createRuleStyleDeclaration: (context, css, baseUrl) =>
          new RuleStyleDeclarationStore(context, css, baseUrl),
        canonicalizePageSelectors: (prelude: string) => {
          try {
            return ks_canonicalize_page_selectors(prelude);
          } catch {
            return undefined;
          }
        },
        characterSet: documentCharacterSet(navigateOptions?.charset),
        encodingName: (label: string) => {
          try {
            return ks_encoding_name(label);
          } catch {
            return undefined;
          }
        },
        percentEncodeAfterEncoding: ks_percent_encode_after_encoding,
        encodeHtml: ks_encode_html,
        getCurrentUrl: () => state.pageUrl,
        // History and origin checks use the committed document URL, not the
        // page URL a cross-document navigation may already have advanced.
        getDocumentUrl: () => state.documentUrl || state.pageUrl,
        setCurrentUrl: (newUrl, kind) => {
          if (typeof newUrl !== "string" || newUrl.length === 0) return;
          const previous = state.pageUrl;
          if (startupCdpDebug) {
            try {
              console.log(
                "[kitesurf-debug] setCurrentUrl",
                JSON.stringify({
                  kind,
                  previous,
                  newUrl,
                  same: previous === newUrl,
                }),
              );
            } catch {}
          }
          state.pageUrl = newUrl;
          // A same-document change, including a history traversal, commits now;
          // a cross-document one waits for the new document, so the current one
          // keeps its URL until then.
          if (kind !== "navigate") state.documentUrl = newUrl;
          if (kind === "hash" && previous !== newUrl && state.window) {
            const stateForPopstate = state.window.history?.state ?? null;
            queuePageTask(() => {
              try {
                const event: any = new (shimEventCtor("HashChangeEvent"))("hashchange", {
                  bubbles: false,
                  cancelable: false,
                  oldURL: previous,
                  newURL: newUrl,
                });
                __ks_dispatchTrusted(state.window, event);
              } catch {}
            });
            queuePageTask(() => {
              try {
                const event: any = new (shimEventCtor("PopStateEvent"))("popstate", {
                  bubbles: false,
                  cancelable: false,
                  state: stateForPopstate,
                });
                __ks_dispatchTrusted(state.window, event);
              } catch {}
            });
            scrollToFragment(newUrl);
          }
          if (previous !== newUrl || kind === "navigate") {
            const navigationType =
              kind === "hash"
                ? "fragment"
                : kind === "pushState" || kind === "replaceState"
                  ? "historyApi"
                  : "other";
            const report = () => {
              try {
                sendUpstreamEvent({
                  event: "kitesurf.navigatedWithinDocument",
                  params: {
                    url: newUrl,
                    navigationType,
                    kind,
                    previousUrl: previous,
                  },
                });
              } catch {}
            };
            // A cross-document navigation retires this isolate, so report it after the running
            // script, as Chrome does: the evaluate that set the location must reply first.
            if (kind === "navigate") nativeSetTimeout(() => runAfterPendingReply(report), 0);
            else report();
          }
        },
        getRectByAuthId: (authId: number) => {
          if (typeof authId !== "number" || authId <= 0) return null;
          const paint = geometryDom();
          if (!paint) return null;
          try {
            return rectWithScrollOffset(paint.getBoundingClientRect(authId));
          } catch {
            invalidatePaintDom();
            return null;
          }
        },
        getScrollInfoByAuthId: (authId: number) => {
          if (typeof authId !== "number" || authId <= 0) return null;
          const paint = geometryDom();
          if (!paint) return null;
          try {
            return paint.nodeScrollInfo(authId);
          } catch {
            invalidatePaintDom();
            return null;
          }
        },
        getOffsetMetricsByAuthId: (authId: number) => {
          if (typeof authId !== "number" || authId <= 0) return null;
          const paint = geometryDom();
          if (!paint) return null;
          try {
            return paint.offsetMetrics(authId);
          } catch {
            invalidatePaintDom();
            return null;
          }
        },
        getStickyShiftByAuthId: (authId: number) => {
          if (typeof authId !== "number" || authId <= 0) return null;
          const paint = geometryDom();
          if (!paint) return null;
          try {
            return paint.stickyShift(authId);
          } catch {
            invalidatePaintDom();
            return null;
          }
        },
        hitTestViaPaint: (x: number, y: number) => {
          const paint = ensurePaintDom();
          if (!paint) return -1;
          try {
            const id = paint.elementFromPoint(x + state.scrollX, y + state.scrollY);
            return typeof id === "number" && id >= 0 ? id : -1;
          } catch {
            invalidatePaintDom();
            return -1;
          }
        },
        hitTestElementsViaPaint: (x: number, y: number) => {
          const paint = ensurePaintDom();
          if (!paint || paint.layoutMode?.() === "off") return null;
          try {
            return Array.from(paint.elementsFromPoint(x + state.scrollX, y + state.scrollY));
          } catch {
            invalidatePaintDom();
            return null;
          }
        },
        getComputedStyleForAuthId: (authId: number, pseudo?: string) =>
          computedStyleForAuthId(authId, pseudo),
        getComputedStyleValueForAuthId: (authId: number, name: string) =>
          computedStyleValueForAuthId(authId, name),
        getExternalSheetRules: (nodeId: number) => externalSheetRulesForNode(nodeId),
        getScrollOffset: () => ({ x: state.scrollX, y: state.scrollY }),
        setScrollOffset: (x: number, y: number) => setScrollOffset(x, y),
        setWheelScrollOffset: (x: number, y: number) =>
          setScrollOffset(
            x,
            y,
            Number(navigateOptions?.ttyCellW) || 0,
            Number(navigateOptions?.ttyCellH) || 0,
          ),
        armTransitionDrain,
      }),
    );
    state.document = built.document;
    state.window = built.window;
    try {
      void resolveExternalSvgSprites();
    } catch {}
    state.setReadyState = built.setReadyState || (() => {});
    state.drainCookieWrites = built.drainCookieWrites || (() => []);
    state.setCookieString = built.setCookieString || (() => {});
    state.resolveNodeId = built.nodeFor || (() => null);
    state.notifyImageResults = built.notifyImageResults || (() => {});
    state.notifyStylesheetResults = built.notifyStylesheetResults || (() => {});
    getInternalState().fetchTextTrack = (url: string) => fetchTextResource(url, "TextTrack");
    state.getActiveElement = built.getActiveElement || (() => null);
    state.drainCdpMutationsRaw = built.drainCdpMutations || (() => []);
    __ks_dispatchTrustedEvent = built.__ks_dispatchTrustedEvent || null;
    __ks_activateLabel = built.__ks_activateLabel;
    __ks_commitTextChange = built.__ks_commitTextChange;
    state.dispatchTrustedEvent = __ks_dispatchTrusted;
    const resourceTimings: ResourceTimingSeed[] = [];
    {
      const seenResourceNames = new Set<string>();
      const addResourceTiming = (seed: ResourceTimingSeed): void => {
        if (seenResourceNames.has(seed.name)) return;
        seenResourceNames.add(seed.name);
        resourceTimings.push(seed);
      };
      for (const seed of navigateOptions?.resourceTimings ?? []) addResourceTiming(seed);
      for (const seed of startupResourceTimings(safeUrl)) addResourceTiming(seed);
    }
    installGlobals(state.document, state.window, built, {
      resourceTimings,
      crossOriginIsolated: navigateOptions?.crossOriginIsolated === true,
    });
    startParserStylePreloads();
    preinstallStaticIframes();
    ksSpan("dom.mark_engine_functions", null, () =>
      markEngineFunctions([globalThis, state.window, state.document]),
    );
    getInternalState().afterIframeInsert = (iframeEl: unknown) => {
      try {
        handleDynamicIframeInsert(iframeEl);
      } catch (err) {
        try {
          console.warn(
            "[kitesurf-iframe] dynamic-insert handler failed:",
            err instanceof Error ? err.message : String(err),
          );
        } catch {}
      }
    };
    getInternalState().afterIframeRemove = (iframeEl: unknown) => {
      try {
        const frameId = (iframeEl as { __ks_iframeFrameId?: unknown } | null)?.__ks_iframeFrameId;
        if (typeof frameId !== "string" || frameId.length === 0) return;
        unregisterIframe(frameId);
        sendUpstreamEvent({ event: "kitesurf.frameDetached", params: { frameId } });
      } catch {}
    };
    getInternalState().afterIframeSrcChange = (iframeEl: unknown) => {
      try {
        handleIframeSrcChange(iframeEl);
      } catch (err) {
        try {
          console.warn(
            "[kitesurf-iframe] src-change handler failed:",
            err instanceof Error ? err.message : String(err),
          );
        } catch {}
      }
    };
    getInternalState().navigateIframe = (iframeEl: unknown, url: string, post?: IframePost) => {
      try {
        handleIframeSrcChange(iframeEl, url, post);
      } catch (err) {
        warnIframeFailure(err, { operation: "form target navigation", url });
      }
    };
    // The classic bundle catches each script's throw, so it reports through here; the buffer
    // lives in this module, not in the separately bundled internal state.
    getInternalState().pushException = pushException;
    getInternalState().endClassicScript = async () => {
      // Every script settles its microtask chain before the next one runs, and before
      // document.currentScript clears.
      try {
        await drainScriptSettleMicrotasks();
      } catch {}
      try {
        getInternalState().setCurrentScript?.(null);
      } catch {}
    };
    // The parser's script wrappers, taken before page code runs, so each external script's event
    // reaches its own element after inserts shift the ordinals, or after it leaves the tree.
    const parserScripts = new Map<number, { node: ShimElement; src: string }>();
    try {
      const nodes = scriptsInScanOrder();
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        const parsedSrc = node?.getAttribute?.("src")?.trim();
        if (node && parsedSrc) parserScripts.set(i, { node, src: parsedSrc });
      }
    } catch {}
    getInternalState().parserScriptLifecycle = async (domIndex, rawSrc, src, ok) => {
      const parsed = parserScripts.get(domIndex);
      parserScripts.delete(domIndex);
      const target =
        parsed && (parsed.src === rawSrc || parsed.src === src)
          ? parsed.node
          : findParserScript(domIndex, rawSrc, src);
      dispatchLifecycle(target, ok ? "load" : "error", {
        bubbles: false,
        cancelable: false,
      });
      try {
        // Drain the full settle window after onload/onerror so multi-step async handlers finish
        // before the next parser script starts.
        await drainSettleMicrotasks();
      } catch {}
    };
    getInternalState().afterScriptInsert = (info: unknown) => {
      const rec = (info && typeof info === "object" ? info : {}) as {
        id?: unknown;
        src?: unknown;
        source?: unknown;
        type?: unknown;
        integrity?: unknown;
        nonce?: unknown;
        crossOrigin?: unknown;
        written?: unknown;
      };
      const src = typeof rec.src === "string" ? rec.src : "";
      const source = typeof rec.source === "string" ? rec.source : "";
      const integrity = typeof rec.integrity === "string" ? rec.integrity : "";
      const nonce = typeof rec.nonce === "string" ? rec.nonce : "";
      if (src) {
        runInsertedExternalScript({
          id: typeof rec.id === "number" ? rec.id : -1,
          src,
          type: typeof rec.type === "string" ? rec.type : "",
          integrity,
          nonce,
          crossOrigin: typeof rec.crossOrigin === "string" ? rec.crossOrigin : null,
          written: rec.written === true,
        });
        return;
      }
      if (!source) return;
      const runInline = () => {
        const cs = getInternalState();
        const previous = {
          src: cs.currentScriptSrc,
          domIndex: cs.currentScriptDomIndex,
          bodyKey: cs.currentScriptBodyKey,
          rawSrc: cs.currentScriptRawSrc,
          nodeId: cs.currentScriptNodeId,
        };
        try {
          if (rec.type === "module" || (typeof rec.id === "number" && isInShadowTree(rec.id))) {
            cs.setCurrentScript?.(null);
          } else {
            cs.setCurrentScript?.(
              "",
              undefined,
              undefined,
              undefined,
              typeof rec.id === "number" ? rec.id : undefined,
            );
          }
          evalInsertedOnBoa(source);
        } catch (err) {
          try {
            console.warn(
              "[kitesurf] inserted-script eval failed:",
              err instanceof Error ? err.message : String(err),
            );
          } catch {}
        } finally {
          cs.setCurrentScript?.(
            previous.src,
            previous.domIndex,
            previous.bodyKey,
            previous.rawSrc,
            previous.nodeId,
          );
        }
      };
      const inlineMeta = { url: null, nonce, body: source };
      const runGated = (): Promise<void> | undefined => {
        const sync = inlineInsertDecisionSync(inlineMeta);
        if (sync) {
          reportOnly(sync);
          if (sync.allowed) runInline();
          else reportBlocked(sync);
          return undefined;
        }
        return (async () => {
          const verdict = await insertedScriptAllowed(inlineMeta);
          reportOnly(verdict);
          if (!verdict.allowed) {
            reportBlocked(verdict);
            return;
          }
          runInline();
        })();
      };
      if (rec.written === true) queueWrittenScript(runGated, true);
      else void runGated();
    };
    if (typeof built.applyDeclarativeShadowRoots === "function") {
      try {
        built.applyDeclarativeShadowRoots();
      } catch {}
    }
    emitNavigateDiagnostic("end", "shim");
    markPhase("shimMs");
    if (
      fontDeferActive() &&
      hasScriptObservers &&
      state.sandbox.scripts &&
      !state.scriptExecutionDisabled
    ) {
      await awaitDeferredFontBytes();
    }
    emitNavigateDiagnostic("start", "regular_scripts");

    resetConsoleBuffer();
    resetExceptionBuffer();

    const useBundle =
      startupHasClassicRegular || startupHasClassicAsync || startupModuleScriptCount > 0;

    if (
      state.sandbox.scripts &&
      !state.scriptExecutionDisabled &&
      (startupHasClassicRegular || startupModuleScriptCount > 0)
    ) {
      const CSS_CRITICAL_RESOURCE_WAIT_BUDGET_MS = 5000;
      const CSS_CRITICAL_RESOURCE_POLL_INTERVAL_MS = 25;
      const cssStart = Date.now();
      const cssDeadline = cssStart + CSS_CRITICAL_RESOURCE_WAIT_BUDGET_MS;
      let cssWaits = 0;
      for (;;) {
        let pending = false;
        if (state.dom && typeof state.dom.hasPendingCriticalResources === "function") {
          try {
            pending = !!state.dom.hasPendingCriticalResources();
          } catch {}
        }
        if (!pending || Date.now() >= cssDeadline) break;
        cssWaits++;
        await NativePromise.race([
          nativeSleep(CSS_CRITICAL_RESOURCE_POLL_INTERVAL_MS),
          nextResourceSettle(),
        ]);
      }
      if (cssWaits > 0) {
        bundleExec.push(`css-block:${Date.now() - cssStart}ms`);
      }
    }
    const scanFaces = scanFacesPending();
    if (scanFaces) {
      const fontsStart = Date.now();
      await scanFaces;
      bundleExec.push(`fonts-block:${Date.now() - fontsStart}ms`);
    }
    if (
      navigateOptions?.earlyScene &&
      state.sandbox.scripts &&
      !state.scriptExecutionDisabled &&
      (startupHasClassicRegular || startupModuleScriptCount > 0)
    ) {
      const earlySceneStart = nowMs();
      await sendEarlyScene(navigateOptions.earlyScene);
      bundleExec.push(`early-scene:${Math.round(nowMs() - earlySceneStart)}ms`);
    }
    let scriptCount = 0;
    let legacyPlan: ReturnType<typeof planScripts> | null = null;

    if (!state.sandbox.scripts || state.scriptExecutionDisabled) {
      // Without scripts the document still parses, lays out and fires lifecycle events.
      bundleExec.push(
        !state.sandbox.scripts ? "sandbox:scripts-disabled" : "emulation:scripts-disabled",
      );
      if (state.sandbox.scripts && startupHasPreNav) {
        await runPreNavBucket(bundleExec, nowMs(), nowMs);
      }
    } else if (useBundle) {
      if (startupHasClassicRegular) {
        bundleExec.push("classic:start");
        const scriptStartedAt = nowMs();
        if (startupCdpDebug) {
          try {
            getInternalState().bundleDiag = null;
          } catch {}
        }
        await runClassicRegularBucket(bundleExec, scriptStartedAt, nowMs);
      } else {
        bundleExec.push("classic:skipped(no-bundle)");
      }
      emitNavigateDiagnostic("end", "regular_scripts");
      markPhase("regularScriptsMs");
      emitNavigateDiagnostic("start", "module_scripts");

      if (startupModuleScriptCount > 0) {
        installInitShims();
      }
      bundleExec.push("module:count=" + startupModuleScriptCount);
      const MAX_MODULE_ERRORS_LOGGED = 3;
      const MAX_MODULE_ERROR_MESSAGE_CHARS = 200;

      let moduleSuccessCount = 0;
      let moduleFailureCount = 0;
      try {
        const pendingImports: Array<Promise<void>> = [];
        const trackModuleImport = (
          moduleIndex: number,
          moduleUrl: string,
          modulePromise: Promise<unknown>,
        ): Promise<void> =>
          modulePromise.then(
            () => {
              moduleSuccessCount++;
            },
            (error) => {
              moduleFailureCount++;
              if (moduleFailureCount <= MAX_MODULE_ERRORS_LOGGED) {
                const errorMessage = errorMessageOrValue(error).slice(
                  0,
                  MAX_MODULE_ERROR_MESSAGE_CHARS,
                );
                bundleExec.push("module:err[" + moduleIndex + "]=" + errorMessage);
              }
              pushException(error, {
                scriptId: "bundle:module-" + moduleIndex,
                url: moduleUrl || "/__ks_user_module_" + moduleIndex + ".js",
                text: "Uncaught",
              });
              try {
                if (state.window) {
                  const ErrorEventCtor =
                    (state.window as any).ErrorEvent ?? (globalThis as any).ErrorEvent;
                  if (typeof ErrorEventCtor === "function") {
                    const ev = new ErrorEventCtor("error", {
                      message: errorMessageOrValue(error),
                      filename: moduleUrl || "",
                      error,
                      cancelable: true,
                    });
                    __ks_dispatchTrusted(state.window, ev);
                  }
                }
              } catch {}
              console.error(
                "[kitesurf] user module " + moduleIndex + " (" + moduleUrl + ") threw:",
                error,
              );
            },
          );
        for (let moduleIndex = 0; moduleIndex < startupModuleScriptCount; moduleIndex++) {
          const moduleUrl = startupModuleScriptUrls[moduleIndex] ?? "";
          const moduleImport = trackModuleImport(moduleIndex, moduleUrl, importModule(moduleUrl));
          const outcome = await NativePromise.race([
            moduleImport.then(() => "settled" as const),
            nativeSleep(0).then(() => "pending" as const),
          ]);
          if (outcome === "pending") {
            bundleExec.push("module:tla-parked[" + moduleIndex + "]");
            drainInitShims();
            drainDeferParked();
            installInitShims();
            pendingImports.push(moduleImport);
          }
        }
        if (pendingImports.length > 0) {
          drainInitShims();
          await NativePromise.race([
            NativePromise.all(pendingImports),
            nativeSleep(TLA_SETTLE_BUDGET_MS),
          ]);
        }
      } finally {
        if (startupModuleScriptCount > 0) {
          drainInitShims();
        }
        drainDeferParked();
        bundleExec.push(
          "module:done(ok=" + moduleSuccessCount + ",err=" + moduleFailureCount + ")",
        );
      }
      emitNavigateDiagnostic("end", "module_scripts");
      markPhase("moduleScriptsMs");

      scriptCount = Array.isArray(startupScriptDescriptors) ? startupScriptDescriptors.length : 0;
    } else {
      const scripts = extractScripts();
      const plan = planScripts(scripts);
      legacyPlan = plan;

      await runRegularPhase(plan);
      emitNavigateDiagnostic("end", "regular_scripts");
      markPhase("regularScriptsMs");
      emitNavigateDiagnostic("start", "module_scripts");

      await runModulePhase(plan);
      emitNavigateDiagnostic("end", "module_scripts");
      markPhase("moduleScriptsMs");

      scriptCount = scripts.length;
    }

    // document.write'd scripts are parser-inserted, so DCL waits for them.
    // Without this, a loader that writes its modules (tdl.js) has none of
    // them defined when a ready handler runs.
    emitNavigateDiagnostic("start", "written_scripts");
    const writtenOk = await drainWrittenScripts(WRITTEN_SCRIPT_DRAIN_MS);
    emitNavigateDiagnostic("end", "written_scripts");
    bundleExec.push("written:done(ok=" + writtenOk + ")");

    state.setReadyState("interactive");
    dispatchLifecycle(state.document, "readystatechange", { bubbles: false });
    // Scroll to the fragment identifier; HTML browsing-the-web section.
    // https://html.spec.whatwg.org/multipage/browsing-the-web.html
    scrollToFragment(state.pageUrl);
    markDocumentPerformanceTiming("domContentLoadedStart");
    dispatchLifecycle(state.document, "DOMContentLoaded", {
      bubbles: true,
      cancelable: false,
    });
    markDocumentPerformanceTiming("domContentLoadedEnd");

    const startedAsyncAndLoadAt = nowMs();
    state.loadCompletion = (async () => {
      const loadPhases: Record<string, number> = {};
      let loadPhaseStartedAt = startedAsyncAndLoadAt;
      const markLoadPhase = (name: string) => {
        const phaseEndedAt = nowMs();
        loadPhases[name] = +(phaseEndedAt - loadPhaseStartedAt).toFixed(3);
        loadPhaseStartedAt = phaseEndedAt;
      };

      emitNavigateDiagnostic("start", "async_scripts");
      if (useBundle && state.sandbox.scripts && !state.scriptExecutionDisabled) {
        if (startupHasClassicAsync) {
          try {
            const mod = (await importModule("./__ks_user_classic_async.js")) as {
              default?: { run?: () => unknown };
              run?: () => unknown;
            };
            const run = (mod && mod.default && mod.default.run) || mod.run;
            if (typeof run === "function") {
              await run();
            } else {
              console.error(
                "[kitesurf] classic async bucket: no run() export",
                Object.keys(mod || {}),
              );
            }
          } catch (err) {
            pushException(err, {
              scriptId: "bundle:classic-async",
              url: "/__ks_user_classic_async.js",
              text: "Uncaught",
            });
            console.error("[kitesurf] classic async bucket threw:", err);
          }
        }
      } else if (legacyPlan) {
        await runAsyncPhase(legacyPlan);
      }
      emitNavigateDiagnostic("end", "async_scripts");
      markLoadPhase("asyncScriptsMs");

      emitNavigateDiagnostic("start", "resource_drain");
      {
        const RESOURCE_WAIT_BUDGET_MS = 25_000;
        const POLL_INTERVAL_MS = 10;
        const SUBRESOURCE_INFLIGHT_WAIT_BACKSTOP_MS = 1_000;
        const QUIET_TURNS = Math.max(1, startupResourceDrainQuietTurns);
        const MAX_RESOURCE_DRAIN_POLLS = 400;
        const resourceDrainStartedAt = nowMs();
        const statsAtStart = snapshotFetchStats();
        let pollCount = 0;
        let activityWaveCount = 0;
        let quietTurns = 0;
        let iframeGateExpired = false;
        while (true) {
          if (sessionClosing) throw SESSION_CLOSED_ERROR;
          if (pollCount > MAX_RESOURCE_DRAIN_POLLS) break;
          let hasCriticalResources = false;
          if (state.dom && typeof state.dom.hasPendingCriticalResources === "function") {
            try {
              hasCriticalResources = !!state.dom.hasPendingCriticalResources();
            } catch {
              hasCriticalResources = false;
            }
          }
          try {
            reevaluateDeferredUrls();
          } catch {}
          const hasBlockingSubresources = blockingInflightCount() > 0;
          const iframeGateHeld = awaitingIframeInstalls;
          const iframeInstallGatePending =
            iframeGateHeld && nowMs() - resourceDrainStartedAt < IFRAME_INSTALL_WAIT_MS;
          if (iframeGateHeld && !iframeInstallGatePending && !iframeGateExpired) {
            iframeGateExpired = true;
            console.warn(
              "[kitesurf-iframe] load gate expired after " +
                IFRAME_INSTALL_WAIT_MS +
                "ms without an iframeInstallsSettled; `load` was held " +
                "for the full backstop",
            );
          }
          if (!hasCriticalResources && !hasBlockingSubresources && !iframeInstallGatePending) {
            if (quietTurns >= QUIET_TURNS) break;
            quietTurns++;
            pollCount++;
            await drainSettleMicrotasks();
            try {
              pumpPageTask();
            } catch (e) {
              reportEngineError("runtime", e, "pumpPageTask threw during load settle");
            }
            try {
              (state.dom as { pumpResourceMessages?: () => void } | null)?.pumpResourceMessages?.();
            } catch {}
            if (pageTimerDueWithin(POLL_INTERVAL_MS)) {
              await NativePromise.race([
                nativeSleep(POLL_INTERVAL_MS),
                nextTimerTask(),
                sessionClosingSignal,
              ]);
            }
          } else {
            if (quietTurns > 0) activityWaveCount++;
            quietTurns = 0;
            pollCount++;
            if (hasBlockingSubresources) {
              await NativePromise.race([
                waitForInflightZero(),
                nativeSleep(SUBRESOURCE_INFLIGHT_WAIT_BACKSTOP_MS),
                sessionClosingSignal,
              ]);
              // waitForInflightZero can resolve in a microtask when inflight
              // flickers to zero; yield a macrotask so busy pages never pin
              // the isolate in a microtask chain.
              await nativeSleep(0);
            } else {
              await NativePromise.race([nativeSleep(POLL_INTERVAL_MS), sessionClosingSignal]);
            }
          }
          if (nowMs() - resourceDrainStartedAt > RESOURCE_WAIT_BUDGET_MS) break;
        }
        const statsAtEnd = snapshotFetchStats();
        emitNavigateDiagnostic("end", "resource_drain", {
          polls: pollCount,
          waves: activityWaveCount,
          ...(iframeGateExpired ? { iframe_gate_expired: true } : {}),
          d_count: statsAtEnd.count - statsAtStart.count,
          d_slot_ms: Math.round(statsAtEnd.slotMs - statsAtStart.slotMs),
          d_fetch_ms: Math.round(statsAtEnd.fetchMs - statsAtStart.fetchMs),
          d_deliver_ms: Math.round(statsAtEnd.deliverMs - statsAtStart.deliverMs),
          max_deliver_ms: Math.round(statsAtEnd.maxDeliverMs),
        });
      }
      markLoadPhase("resourceDrainMs");

      try {
        const bodyEl = (state.document as any)?.body;
        const attrs = bodyEl?.attributes;
        if (attrs) {
          for (const attribute of Array.from(attrs as ArrayLike<any>)) {
            const attributeName = String((attribute as any)?.name || "");
            if (attributeName.startsWith("on")) {
              compileEventAttribute(bodyEl, attributeName);
            }
          }
        }
      } catch {}

      const getSettleState = (): [number, number, number] => [
        cascadeSeq() | 0,
        timersScheduledCount(),
        blockingInflightCount(),
      ];
      const settleBaseline = getSettleState();

      state.loadEventFired = true;
      state.setReadyState("complete");
      markDocumentPerformanceTiming("domComplete");
      dispatchLifecycle(state.document, "readystatechange", { bubbles: false });
      markDocumentPerformanceTiming("loadStart");
      dispatchLifecycle(state.window, "load", { bubbles: false });
      markDocumentPerformanceTiming("loadEnd");
      dispatchLifecycle(state.window, "pageshow", { bubbles: false });

      let postLoadPassCount = 0;
      let previousSettleState = settleBaseline;
      const settleStartedAt = nowMs();
      const SETTLE_BUDGET_MS = 250;
      const MAX_POST_LOAD_SETTLE_PASSES = 3;
      for (let pass = 0; pass < MAX_POST_LOAD_SETTLE_PASSES; pass++) {
        await drainSettleMicrotasks();
        const currentSettleState = getSettleState();
        const outputMoved =
          currentSettleState[0] !== previousSettleState[0] ||
          currentSettleState[2] !== previousSettleState[2];
        const timersMoved = currentSettleState[1] !== previousSettleState[1];
        previousSettleState = currentSettleState;
        if (!outputMoved && !timersMoved) break;
        if (!outputMoved && pass > 0) break;
        if (nowMs() - settleStartedAt > SETTLE_BUDGET_MS) break;
        postLoadPassCount++;
        await yieldToPageTasks();
      }
      {
        const finalSettleState = getSettleState();
        loadPhases.plPasses = postLoadPassCount;
        loadPhases.plMutations = finalSettleState[0] - settleBaseline[0];
        loadPhases.plTimers = finalSettleState[1] - settleBaseline[1];
        loadPhases.plInflightEnd = finalSettleState[2];
      }
      try {
        startLateSpriteSweep();
      } catch {}
      // Start fetching @font-face rules activated during hydration before capture waits on them.
      if (!fontDeferActive()) {
        discoverFontFaces();
      }
      markLoadPhase("postLoadDrainMs");

      return {
        console: drainConsole(),
        cookieWrites: state.drainCookieWrites(),
        cdpMutations: drainCdpMutations(),
        exceptions: drainExceptions(),
        phases: loadPhases,
        readyAt: Date.now(),
      };
    })();
    state.settleLoadCompletionArmed();
    getInternalState().mutationSeq += 1;

    return {
      title: "",
      nodeCount: 0,
      documentNodeId: 0,
      url: safeUrl,
      scriptCount,
      readyState: "interactive",
      console: drainConsole(),
      cookieWrites: state.drainCookieWrites(),
      cdpMutations: drainCdpMutations(),
      exceptions: drainExceptions(),
      phases,
      bundleExec,
      fontDegradedReads: deferredDegradedReads(),
    };
  }

  async awaitLoad(): Promise<LoadCompletion> {
    // A pipelined awaitLoad may arrive before navigate publishes loadCompletion.
    if (!state.loadCompletion && state.navigateStarted) {
      await state.loadCompletionArmed;
    }
    const loadCompletion = state.loadCompletion;
    if (!loadCompletion) {
      return {
        console: [],
        cookieWrites: [],
        cdpMutations: [],
        exceptions: [],
        phases: {},
      };
    }
    try {
      const summary = await loadCompletion;
      return { ...summary, sentAt: Date.now() };
    } catch (err) {
      console.error("[kitesurf] awaitLoad: loadCompletion rejected:", err);
      return {
        console: drainConsole(),
        cookieWrites: state.drainCookieWrites(),
        cdpMutations: drainCdpMutations(),
        exceptions: drainExceptions(),
        phases: {},
      };
    }
  }

  killIsolate(reason?: string): void {
    const why = reason || "generation retired";
    writeIsolateKillLine(ISOLATE_KILL_MARKER, why);
    abortIsolate(`kitesurf: ${why}`);
  }

  makeRenderPort(): RenderPortContract & Rpc.RpcTargetBranded {
    const host = this;
    class RenderPort extends RpcTarget implements RenderPortContract {
      recordScene(args: QueryDomArgs<"recordScene">) {
        return host.queryDom("recordScene", args || {});
      }
      getPaintResources(args: QueryDomArgs<"getPaintResources">) {
        return host.queryDom("getPaintResources", args || {});
      }
      getFontUrlData(args: QueryDomArgs<"getFontUrlData">) {
        return host.queryDom("getFontUrlData", args || {});
      }
      recordPdfScenes(args: QueryDomArgs<"recordPdfScenes">) {
        return host.queryDom("recordPdfScenes", args || {});
      }
    }
    return new RenderPort();
  }

  openSession(init: ReceivedSessionInit | undefined): RetainedPageScriptSessionTarget {
    try {
      // Props, not env: page modules share this worker and can import its env.
      setTailToken(Reflect.get(Object(this.ctx.props), "KS_TAIL_TOKEN"));
      setIsolateStamp(Reflect.get(Object(this.ctx.props), "KS_ISOLATE_STAMP"));
    } catch {}
    if (startupLagWatchdog) {
      try {
        installLagWatchdog();
      } catch {}
    }
    const self = this;
    // Duplicate these callback stubs; openSession arguments expire when the call returns.
    const raw = init && init.upstream ? init.upstream : null;
    const upstream = raw && raw.dup ? raw.dup() : raw;
    const rawOutbound = init && init.outbound ? init.outbound : null;
    const outbound = rawOutbound && rawOutbound.dup ? rawOutbound.dup() : rawOutbound;
    if (outbound) setSessionOutbound(outbound);
    let closed = false;
    const closeSession = () => {
      if (closed) return;
      closed = true;
      clearUpstreamSender();
      if (upstream) {
        try {
          upstream[Symbol.dispose] && upstream[Symbol.dispose]();
        } catch {}
      }
      if (outbound) {
        clearSessionOutbound(outbound);
        cancelSessionResponseBodies();
        try {
          outbound[Symbol.dispose] && outbound[Symbol.dispose]();
        } catch {}
      }
      sessionClosing = true;
      resolveSessionClosing();
    };
    if (upstream) {
      registerUpstreamSender((message) => {
        const upstreamPromise = upstream(withNavigationCookies(message));
        if (upstreamPromise && upstreamPromise.catch) upstreamPromise.catch(() => {});
      });
    }
    installWasmTerminatedHandler();
    class PageScriptSessionTarget extends RpcTarget implements RetainedPageScriptSessionTarget {
      call<M extends PageScriptMethod>(
        method: M,
        params: PageScriptWireParams[M],
        meta: WireMeta,
      ): Promise<PageScriptReply<M>> {
        return invokeSessionMethod(self, method, params || {}, meta || {});
      }
      makeRenderPort() {
        return self.makeRenderPort();
      }
      async close() {
        // Let the load drain settle before the parent proceeds to kill this isolate.
        closeSession();
        try {
          await state.loadCompletion;
        } catch {}
      }
      [Symbol.dispose]() {
        closeSession();
      }
    }
    return new PageScriptSessionTarget();
  }

  async unload(): Promise<UnloadReply> {
    dispatchWindowUnload();
    if (state.dom) {
      try {
        state.dom.free();
      } catch {}
      state.dom = null;
    }
    invalidatePaintDom();
    state.pageUrl = "";
    state.documentUrl = "";
    state.document = null;
    state.window = null;
    state.setReadyState = () => {};
    const cookieWrites = state.drainCookieWrites();
    state.drainCookieWrites = () => [];
    state.setCookieString = () => {};
    installGlobals(null, null, {});
    return { ok: true, console: drainConsole(), cookieWrites };
  }

  async drainConsole(): Promise<DrainConsoleReply> {
    return {
      console: drainConsole(),
      cookieWrites: state.drainCookieWrites(),
      cdpMutations: drainCdpMutations(),
      exceptions: drainExceptions(),
      documentReopened: takeDocumentReopened(),
    };
  }

  async syncCookies(cookieString: string): Promise<OkReply> {
    state.setCookieString(typeof cookieString === "string" ? cookieString : "");
    return { ok: true };
  }

  async webStorage(params: WebStorageParams): Promise<WebStorageReply> {
    return webStorage(params);
  }

  async installBindings(names: string[]): Promise<OkReply> {
    const list = Array.isArray(names) ? names : [];
    for (const raw of list) {
      const name = typeof raw === "string" && raw ? raw : null;
      if (!name) continue;
      const bindingCallback = function (payload) {
        if (typeof payload !== "string") return;
        sendUpstreamEvent({ event: "kitesurf.bindingCalled", params: { name, payload } });
      };
      try {
        globalThis[name] = bindingCallback;
      } catch {}
    }
    return { ok: true };
  }

  async setFrameBitmap(params: FrameBitmapParams): Promise<FrameBitmapReply> {
    return frameBitmapDeliveryGate.deliver(params);
  }

  async clearFrameBitmap(params: ClearFrameBitmapParams): Promise<OkReply> {
    const ownerBackendNodeId = params?.ownerBackendNodeId;
    if (typeof ownerBackendNodeId !== "number" || !state.dom) return { ok: true };
    if (typeof nativeClearIframeImage !== "function") return { ok: true };
    try {
      nativeApply(nativeClearIframeImage, state.dom, [ownerBackendNodeId]);
      try {
        getInternalState().damageNodes.add(ownerBackendNodeId | 0);
      } catch {}
    } catch {}
    return { ok: true };
  }

  async deliverMessage(params: DeliverMessageParams): Promise<{ ok: boolean; error?: string }> {
    const { dataJson, origin, sourceFrameOwnerId, fromParent, targetFrameId } = params ?? {};
    let data: unknown = null;
    try {
      data = JSON.parse(String(dataJson ?? "null"));
    } catch {}
    const pageGlobal: any = globalThis;
    const win = pageGlobal.window ?? pageGlobal;
    let target: any = win;
    if (typeof targetFrameId === "string" && targetFrameId.length > 0) {
      const frameWindow = lookupFrameWindow(targetFrameId);
      if (!frameWindow) return { ok: false, error: "Execution context was destroyed." };
      target = frameWindow;
    }
    let source: unknown = null;
    if (fromParent) {
      source = target.parent ?? null;
    } else if (typeof sourceFrameOwnerId === "number" && sourceFrameOwnerId > 0) {
      try {
        const iframes = pageGlobal.document?.querySelectorAll?.("iframe") ?? [];
        for (const iframeElement of iframes) {
          if (iframeElement && (iframeElement as any)._id === sourceFrameOwnerId) {
            source = (iframeElement as any).contentWindow ?? null;
            break;
          }
        }
      } catch {}
    }
    try {
      const MessageEventConstructor: any = pageGlobal.MessageEvent;
      const event = new MessageEventConstructor("message", {
        data,
        origin: String(origin ?? ""),
        source,
      });
      if (target !== win) {
        // A parent-hosted facade has no EventTarget machinery, so its onmessage property is the
        // handler the page set on the frame window.
        runPageTaskOrQueue(() => {
          let handler: unknown;
          try {
            handler = Reflect.get(target, "onmessage");
          } catch {
            return;
          }
          if (typeof handler !== "function") return;
          try {
            Reflect.apply(handler, target, [event]);
          } catch {}
        });
        return { ok: true };
      }
      runPageTaskOrQueue(() => win.dispatchEvent(event));
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e instanceof Error ? e.message : String(e) };
    }
  }

  async deliverWorkerEvent(params: WorkerEventParams): Promise<OkReply> {
    runPageTaskOrQueue(() => deliverWorkerEvent(params));
    return { ok: true };
  }

  async installIframeContent(params: IframeContentParams): Promise<OkReply> {
    const {
      ownerBackendNodeId,
      html,
      url,
      baseUrl,
      failed,
      frameId,
      mimeType,
      crossOrigin,
      sandbox,
      doctype,
    } = params ?? {};
    const iframeElement = state.resolveNodeId?.(ownerBackendNodeId);
    if (!iframeElement || String(iframeElement.tagName || "").toLowerCase() !== "iframe") {
      return { ok: true };
    }
    if (crossOrigin === true) {
      installCrossOriginFacade(iframeElement, typeof url === "string" ? url : "");
      (iframeElement as any).__ks_iframeFrameId = frameId;
      unregisterIframe(frameId);
      fireIframeLoad(iframeElement);
      return { ok: true };
    }
    let hasSrcOrSrcdoc = false;
    try {
      hasSrcOrSrcdoc =
        iframeElement.hasAttribute?.("src") === true ||
        iframeElement.hasAttribute?.("srcdoc") === true;
    } catch {}
    if (
      (!url || url === "about:blank") &&
      !hasSrcOrSrcdoc &&
      (iframeElement as any).__ks_iframeContentDocument
    ) {
      (iframeElement as any).__ks_iframeFrameId = frameId;
      registerSameOriginIframe(frameId, iframeElement);
      return { ok: true };
    }
    let contentDoc: FrameDocument | null = null;
    try {
      const DOMParserConstructor = ksGlobal.DOMParser;
      // An about:blank document has no doctype, so it is in quirks mode.
      const sourceHtml =
        !failed && typeof html === "string" && html.length > 0
          ? html
          : !url || url === "about:blank"
            ? "<html><head></head><body></body></html>"
            : "<!doctype html><html><head></head><body></body></html>";
      if (DOMParserConstructor) {
        const parser = new DOMParserConstructor();
        const parserMime = pickDomParserMime(mimeType);
        contentDoc = parser.parseFromString(sourceHtml, parserMime);
        if (contentDoc) (contentDoc as any)._mutable = true;
        // An XML child's doctype carries an internal subset the HTML snapshot drops, so it
        // arrives separately for isEqualNode to compare.
        if (contentDoc && doctype) {
          (contentDoc as { __ksSetDoctype?: (doctype: unknown) => void }).__ksSetDoctype?.(doctype);
        }
        // A facade parsed here must not keep an inline handler from a script-disabled child.
        if (contentDoc && ((sandbox && !sandbox.scripts) || state.scriptExecutionDisabled)) {
          stripInlineHandlers(contentDoc);
        }
        // An initial about:blank child inherits its creator's referrer.
        setFrameReferrer(
          contentDoc,
          typeof url === "string" && url && url !== "about:blank"
            ? frameNavigationReferrer(url)
            : state.pageUrl,
        );
        // The document base is the embedder's URL for srcdoc; the frame URL stays about:srcdoc.
        const documentUrl = typeof baseUrl === "string" && baseUrl ? baseUrl : url;
        if (contentDoc && typeof documentUrl === "string" && documentUrl.length > 0) {
          try {
            Object.defineProperty(contentDoc, "_baseUrl", {
              value: documentUrl,
              configurable: true,
              writable: true,
            });
          } catch {}
        }
      }
    } catch (err) {
      try {
        console.warn(
          "[kitesurf-iframe] parseFromString failed for " + url + ":",
          err instanceof Error ? err.message : String(err),
        );
      } catch {}
    }
    const contentWindow: Record<string, unknown> = {
      document: contentDoc,
      parent: ksGlobal.window ?? globalThis,
      top: ksGlobal.window ?? globalThis,
      frames: [],
      name: (() => {
        try {
          return String(iframeElement.getAttribute?.("name") ?? "");
        } catch {
          return "";
        }
      })(),
      addEventListener() {},
      removeEventListener() {},
      dispatchEvent() {
        return true;
      },
    };
    setIframeFacadeLocation(
      contentWindow,
      iframeElement,
      contentDoc ? url || "about:blank" : "about:blank",
    );
    contentWindow.self = contentWindow;
    contentWindow.window = contentWindow;
    contentWindow.frameElement = iframeElement;
    __decorateContentWindow(contentWindow);
    __wireContentWindowPostMessage(contentWindow, iframeElement);
    if (contentDoc) {
      try {
        Object.defineProperty(contentDoc, "defaultView", {
          value: contentWindow,
          configurable: true,
        });
      } catch {}
    }
    (iframeElement as any).__ks_iframeContentDocument = contentDoc;
    (iframeElement as any).__ks_iframeContentWindow = contentWindow;
    (iframeElement as any).__ks_iframeFrameId = frameId;
    registerSameOriginIframe(frameId, iframeElement);
    fireIframeLoad(iframeElement);
    return { ok: true };
  }

  async iframeInstallsSettled(): Promise<OkReply> {
    awaitingIframeInstalls = false;
    return { ok: true };
  }

  async evaluate(expression: string, options: EvalOptions): Promise<EvalResult> {
    const returnByValue = !!(options && options.returnByValue);
    const awaitPromise = options === undefined ? true : options.awaitPromise !== false;
    const expr = typeof expression === "string" ? expression : "undefined";
    const frameId = options?.frameId;
    if (frameId) {
      const frameWindow = lookupFrameWindow(frameId);
      if (!frameWindow) {
        return drainEvalResult(packException(new Error("Execution context was destroyed.")));
      }
      return await runExpression(expr, {
        returnByValue,
        awaitPromise,
        frame: { frameId, window: frameWindow },
      });
    }
    return await runExpression(expr, { returnByValue, awaitPromise });
  }

  async compileScript(
    expression: string,
    sourceURL: string,
    persistScript: boolean,
  ): Promise<CompileScriptReply> {
    const expr = typeof expression === "string" ? expression : "";
    const url = typeof sourceURL === "string" ? sourceURL : "";
    try {
      // eslint-disable-next-line no-new, no-new-func
      new Function(expr);
    } catch (err) {
      return packException(err);
    }
    if (!persistScript) {
      return { ok: true, scriptId: null };
    }
    const scriptId = compileScriptEntry(expr, url);
    return { ok: true, scriptId };
  }

  async runScript(scriptId: string, options: EvalOptions): Promise<RunScriptReply> {
    const returnByValue = !!(options && options.returnByValue);
    const awaitPromise = options === undefined ? true : options.awaitPromise !== false;
    const entry = getCompiledScript(scriptId);
    if (!entry) {
      return packException(new Error(`No script with id ${scriptId} (was the context evicted?)`));
    }
    let expr = entry.source;
    if (entry.sourceURL) {
      expr = expr + "\n//# sourceURL=" + entry.sourceURL;
    }
    const frameId = options?.frameId;
    if (frameId) {
      const frameWindow = lookupFrameWindow(frameId);
      if (!frameWindow) {
        return drainEvalResult(packException(new Error("Execution context was destroyed.")));
      }
      return await runExpression(expr, {
        returnByValue,
        awaitPromise,
        frame: { frameId, window: frameWindow },
      });
    }
    return await runExpression(expr, { returnByValue, awaitPromise });
  }

  async callFunctionOn(
    functionDeclaration: string,
    argumentSpecs: ArgSpec[],
    options: CallFunctionOnOptions,
  ): Promise<EvalResult> {
    const returnByValue = !!(options && options.returnByValue);
    const awaitPromise = options === undefined ? true : options.awaitPromise !== false;
    const thisObjectId =
      options && typeof options.thisObjectId === "string" ? options.thisObjectId : null;
    const functionSource =
      typeof functionDeclaration === "string" ? functionDeclaration : "undefined";
    const decodeArgSpecs = (): unknown[] =>
      (Array.isArray(argumentSpecs) ? argumentSpecs : []).map((spec) => {
        if (typeof spec === "string") {
          try {
            return JSON.parse(spec);
          } catch {
            return undefined;
          }
        }
        if (spec && typeof spec === "object") {
          if (typeof spec.objectId === "string") return lookupHandle(spec.objectId);
          if (typeof spec.json === "string") {
            try {
              return JSON.parse(spec.json);
            } catch {
              return undefined;
            }
          }
        }
        return undefined;
      });
    const frameId =
      options?.frameId ?? (thisObjectId ? lookupHandleFrame(thisObjectId) : undefined);
    if (frameId) {
      const frameWindow = lookupFrameWindow(frameId);
      if (!frameWindow) {
        return drainEvalResult(packException(new Error("Execution context was destroyed.")));
      }
      const thisValue = thisObjectId !== null ? lookupHandle(thisObjectId) : undefined;
      let frameResult: EvalResultBody;
      try {
        const boaResult = await ks_call_cdp_in_frame(
          functionSource,
          thisValue,
          decodeArgSpecs(),
          frameId,
          frameWindow,
          awaitPromise,
          returnByValue,
        );
        frameResult = packBoaResult(boaResult, returnByValue, frameId);
      } catch (boaError) {
        frameResult = packException(
          boaError instanceof Error ? boaError : new Error(String(boaError)),
        );
      }
      return drainEvalResult(frameResult);
    }
    let result: EvalResultBody;
    try {
      const factory = new SyncFunction("return (" + functionSource + ");");
      const pageFunction = factory();
      if (typeof pageFunction !== "function") {
        throw new TypeError("functionDeclaration did not evaluate to a function");
      }
      const thisValue =
        thisObjectId !== null ? (lookupHandle(thisObjectId) ?? globalThis) : globalThis;
      let value = pageFunction.apply(thisValue, decodeArgSpecs());
      if (awaitPromise && value && typeof value.then === "function") {
        value = await value;
      }
      result = packResult(value, returnByValue);
    } catch (error) {
      if (
        error instanceof Error &&
        error.name === "EvalError" &&
        typeof error.message === "string" &&
        error.message.includes("Code generation from strings disallowed")
      ) {
        const thisValue =
          thisObjectId !== null ? (lookupHandle(thisObjectId) ?? globalThis) : globalThis;
        try {
          const boaResult = await ks_call_cdp(
            functionSource,
            thisValue,
            decodeArgSpecs(),
            awaitPromise,
            returnByValue,
          );
          result = packBoaResult(boaResult, returnByValue);
        } catch (boaError) {
          result = packException(
            boaError instanceof Error ? boaError : new Error(String(boaError)),
          );
        }
      } else {
        result = packException(error);
      }
    }
    return drainEvalResult(result);
  }

  async releaseObject(objectId: string): Promise<OkReply> {
    releaseHandle(objectId);
    return { ok: true };
  }

  async getProperties(
    objectId: string,
    options: { ownProperties?: boolean },
  ): Promise<{ result: PropertyDescriptor[] }> {
    const ownOnly = !options || options.ownProperties !== false;
    const objectValue = lookupHandle(objectId);
    if (
      objectValue === null ||
      (typeof objectValue !== "object" && typeof objectValue !== "function")
    ) {
      return { result: [] };
    }
    const result: PropertyDescriptor[] = [];
    const seen = new Set();
    const collect = (target, isOwn) => {
      let names;
      try {
        names = Object.getOwnPropertyNames(target);
      } catch {
        return;
      }
      for (const name of names) {
        if (seen.has(name)) continue;
        seen.add(name);
        let descriptor;
        try {
          descriptor = Object.getOwnPropertyDescriptor(target, name);
        } catch {
          continue;
        }
        if (!descriptor) continue;
        const entry: PropertyDescriptor = {
          name,
          configurable: !!descriptor.configurable,
          enumerable: !!descriptor.enumerable,
          isOwn,
        };
        if ("value" in descriptor) {
          entry.writable = !!descriptor.writable;
          try {
            entry.value = packResult(descriptor.value, false);
          } catch {}
        } else {
          if (typeof descriptor.get === "function") {
            try {
              entry.get = packResult(descriptor.get, false);
            } catch {}
          }
          if (typeof descriptor.set === "function") {
            try {
              entry.set = packResult(descriptor.set, false);
            } catch {}
          }
        }
        result.push(entry);
      }
    };
    collect(objectValue, true);
    if (!ownOnly) {
      const MAX_PROTOTYPE_DESCRIPTOR_CHAIN_DEPTH = 6;
      let proto = null;
      try {
        proto = Object.getPrototypeOf(objectValue);
      } catch {}
      let depth = 0;
      while (proto && depth++ < MAX_PROTOTYPE_DESCRIPTOR_CHAIN_DEPTH) {
        collect(proto, false);
        try {
          proto = Object.getPrototypeOf(proto);
        } catch {
          break;
        }
      }
    }
    return { result };
  }

  async dispatchMouseEvent(type: string, init: MouseEventInit): Promise<MouseDispatchReply> {
    if (!state.document || typeof ksEventCtors.MouseEvent !== "function") {
      return {
        console: drainConsole(),
        cookieWrites: state.drainCookieWrites(),
        cdpMutations: drainCdpMutations(),
        defaultPrevented: false,
      };
    }
    let defaultPrevented = false;
    let navigateTo: string | null = null;
    let navigateReferrerPolicy = "";
    let hashNavigateTo: string | null = null;
    let navigatePost: ReturnType<typeof takePendingSubmitNav> = null;
    const internalState = getInternalState();
    internalState.dispatchingUserEvent = true;
    internalState.pendingSubmitNav = null;
    try {
      const eventType = String(type || "click");
      const clientX = init && typeof init.clientX === "number" ? init.clientX : 0;
      const clientY = init && typeof init.clientY === "number" ? init.clientY : 0;
      const previousMousePosition = eventType === "mousemove" ? lastMousePosition : null;
      const eventInit = {
        ...(init || {}),
        composed: true,
        pageX: clientX + state.scrollX,
        pageY: clientY + state.scrollY,
        movementX: previousMousePosition ? clientX - previousMousePosition.x : 0,
        movementY: previousMousePosition ? clientY - previousMousePosition.y : 0,
      };
      if (eventType === "mousemove" || eventType === "mousedown" || eventType === "mouseup") {
        lastMousePosition = { x: clientX, y: clientY };
        // Resolve :hover against the pointer before the page sees the event, as
        // a browser does; the cascade then reflects it in computed style.
        // https://drafts.csswg.org/selectors-4/#the-hover-pseudo
        try {
          const hoverChanged = (
            state.dom as { setHoverAt?: (x: number, y: number) => boolean } | null
          )?.setHoverAt?.(clientX + state.scrollX, clientY + state.scrollY);
          // A hover restyle is not a DOM mutation, so bump the sequence that
          // computed-style caches key on.
          if (hoverChanged) {
            const internalState = getInternalState();
            internalState.mutationSeq = (internalState.mutationSeq | 0) + 1;
            internalState.lastMutationAt = Date.now();
          }
        } catch {}
      }
      const POINTER_EVENT_TYPES = ["click", "auxclick", "dblclick", "contextmenu"];
      let event: MouseInputEvent;
      if (eventType === "wheel" && typeof ksEventCtors.WheelEvent === "function") {
        event = new (shimEventCtor("WheelEvent"))(eventType, eventInit);
      } else if (
        POINTER_EVENT_TYPES.indexOf(eventType) !== -1 &&
        typeof ksEventCtors.PointerEvent === "function"
      ) {
        event = new (shimEventCtor("PointerEvent"))(eventType, {
          ...eventInit,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
        });
      } else {
        event = new (shimEventCtor("MouseEvent"))(eventType, eventInit);
      }

      let wheelPoint: { x: number; y: number } | null = null;
      if (eventType === "wheel") {
        wheelPoint = wheelPointFor(clientX, clientY, init._kitesurfWheelTransaction === true);
      } else {
        endWheelTransaction();
      }
      let targetEl = mouseTargetAtPoint(eventType, clientX, clientY, event, wheelPoint);
      if (!targetEl) {
        targetEl = state.document.body || state.document.documentElement || state.document;
      }

      if (__ksOverTarget && !__ksIsConnected(__ksOverTarget)) {
        const recomputed = __ksFirstConnected(__ksOverChain);
        __ksSetOverTarget(recomputed);
        __ksFireBoundaryEvent(recomputed, "pointerover", null, true, eventInit);
        __ksFireBoundaryEvent(recomputed, "mouseover", null, true, eventInit);
      }

      const targetChain = __ksAncestorChain(targetEl);
      if (eventType === "mousemove" && __ksOverTarget !== targetEl) {
        const from = __ksOverTarget;
        __ksSetOverTarget(targetEl, targetChain);
        __ksDispatchBoundaryEvents(from, targetEl, eventInit);
      }

      if (targetEl && !__ksIsConnected(targetEl)) {
        const reconnected: MouseTarget | null = __ksFirstConnected(targetChain);
        if (reconnected) {
          targetEl = reconnected;
          if (eventType === "mousemove") __ksSetOverTarget(reconnected);
        }
      }

      if (eventType === "mousedown") {
        __ksMouseDownTarget = targetEl;
      } else if (
        (eventType === "click" || eventType === "dblclick" || eventType === "auxclick") &&
        __ksMouseDownTarget &&
        __ksMouseDownTarget !== targetEl
      ) {
        const common: MouseTarget | null = __ksCommonAncestor(__ksMouseDownTarget, targetEl);
        if (common) targetEl = common;
      }

      const isRangeInput = (element) =>
        element &&
        element.tagName === "INPUT" &&
        element.getAttribute &&
        (element.getAttribute("type") || "").toLowerCase() === "range";
      const applyRangeFromX = (element, clientX) => {
        try {
          const rect = element.getBoundingClientRect();
          if (!rect || !(rect.width > 0)) return false;
          const DEFAULT_RANGE_INPUT_MAX = 100;
          const RANGE_INPUT_THUMB_MIN_RADIUS_PX = 2;
          const RANGE_INPUT_THUMB_HEIGHT_FRACTION = 0.5;
          const RANGE_INPUT_THUMB_WIDTH_FRACTION = 0.25;
          const RANGE_INPUT_THUMB_RADIUS_FACTOR = 0.8;
          const RANGE_INPUT_MIN_TRACK_TRAVEL_PX = 1;
          const min = parseFloat(element.getAttribute("min")) || 0;
          const maxRaw = parseFloat(element.getAttribute("max"));
          const max = Math.max(min, Number.isFinite(maxRaw) ? maxRaw : DEFAULT_RANGE_INPUT_MAX);
          const stepAttr = element.getAttribute("step");
          const step =
            stepAttr === "any"
              ? 0
              : Number.isFinite(parseFloat(stepAttr)) && parseFloat(stepAttr) > 0
                ? parseFloat(stepAttr)
                : 1;
          const thumbRadius =
            Math.max(
              RANGE_INPUT_THUMB_MIN_RADIUS_PX,
              Math.min(
                rect.height * RANGE_INPUT_THUMB_HEIGHT_FRACTION,
                rect.width * RANGE_INPUT_THUMB_WIDTH_FRACTION,
              ),
            ) * RANGE_INPUT_THUMB_RADIUS_FACTOR;
          const travel = Math.max(RANGE_INPUT_MIN_TRACK_TRAVEL_PX, rect.width - 2 * thumbRadius);
          const fraction = Math.min(1, Math.max(0, (clientX - rect.left - thumbRadius) / travel));
          let raw = min + fraction * (max - min);
          if (step > 0) raw = min + Math.round((raw - min) / step) * step;
          raw = Math.min(max, Math.max(min, raw));
          const next = String(raw);
          if (getValueRawOnControl(element) === next) return false;
          setValueRawOnControl(element, next);
          try {
            __ks_dispatchTrusted(
              element,
              new (shimEventCtor("InputEvent"))("input", {
                bubbles: true,
                cancelable: false,
              }),
            );
          } catch {}
          return true;
        } catch {
          return false;
        }
      };
      if (eventType === "mousemove" && __ksRangeDrag && __ksRangeDrag.el) {
        const rangeDrag = __ksRangeDrag;
        if (applyRangeFromX(rangeDrag.el, clientX)) rangeDrag.changed = true;
      } else if (eventType === "mouseup" && __ksRangeDrag && __ksRangeDrag.el) {
        const rangeDrag = __ksRangeDrag;
        if (applyRangeFromX(rangeDrag.el, clientX)) rangeDrag.changed = true;
        if (rangeDrag.changed) {
          try {
            __ks_dispatchTrusted(
              rangeDrag.el,
              new (shimEventCtor("Event"))("change", {
                bubbles: true,
                cancelable: false,
              }),
            );
          } catch {}
        }
        __ksRangeDrag = null;
      }

      const isCheckableTarget =
        eventType === "click" &&
        targetEl &&
        targetEl.tagName === "INPUT" &&
        ((targetEl.type || "").toLowerCase() === "checkbox" ||
          (targetEl.type || "").toLowerCase() === "radio");
      let previousCheckedState;
      const setCheckedRaw = (element, value) => {
        let prototype = Object.getPrototypeOf(element);
        while (prototype) {
          const descriptor = Object.getOwnPropertyDescriptor(prototype, "checked");
          if (descriptor && typeof descriptor.set === "function") {
            descriptor.set.call(element, value);
            return;
          }
          prototype = Object.getPrototypeOf(prototype);
        }
        element.checked = value;
      };
      if (isCheckableTarget) {
        previousCheckedState = !!targetEl.checked;
        const nextCheckedState =
          (targetEl.type || "").toLowerCase() === "checkbox" ? !previousCheckedState : true;
        setCheckedRaw(targetEl, nextCheckedState);
      }

      let compatibilityMouseAllowed = true;
      const dispatchPointerEvent = (eventType) => {
        if (typeof ksEventCtors.PointerEvent !== "function") return true;
        const pointerInit = {
          ...eventInit,
          pointerId: 1,
          pointerType: "mouse",
          isPrimary: true,
        };
        const coalescedEvents =
          eventType === "pointermove"
            ? [new (shimEventCtor("PointerEvent"))(eventType, pointerInit)]
            : undefined;
        return __ks_dispatchTrusted(
          targetEl,
          new (shimEventCtor("PointerEvent"))(eventType, {
            ...pointerInit,
            coalescedEvents,
          }),
        );
      };
      if (eventType === "mousedown") {
        __ksPointerDownCanceled = false;
        __ksPointerDownCanceled = !dispatchPointerEvent("pointerdown");
        compatibilityMouseAllowed = !__ksPointerDownCanceled;
        defaultPrevented = !compatibilityMouseAllowed;
      } else if (eventType === "mousemove") {
        dispatchPointerEvent("pointermove");
        compatibilityMouseAllowed = !__ksPointerDownCanceled;
      } else if (eventType === "mouseup") {
        dispatchPointerEvent("pointerup");
        if (__ksPointerDownCanceled) {
          compatibilityMouseAllowed = false;
          __ksPointerDownCanceled = false;
        }
      }

      const allowed = compatibilityMouseAllowed ? __ks_dispatchTrusted(targetEl, event) : true;
      if (compatibilityMouseAllowed || eventType !== "mousedown") {
        defaultPrevented = !allowed;
      }

      if (eventType === "mousedown" && !defaultPrevented) {
        const focusable = findFocusableAncestor(targetEl);
        if (focusable && typeof focusable.focus === "function") {
          try {
            focusable.focus();
          } catch {}
        } else if (
          state.document &&
          state.document.activeElement &&
          typeof state.document.activeElement.blur === "function"
        ) {
          try {
            state.document.activeElement.blur();
          } catch {}
        }
      }

      const wantsCaretWork =
        (eventType === "mousedown" && !defaultPrevented) ||
        (eventType === "mousemove" && __ksCaretDragActive && (event.buttons & 1) === 1);
      if (wantsCaretWork) {
        updateCaretFromMouse(eventType, event, targetEl, clientX, clientY);
      }
      if (eventType === "mouseup") {
        __ksCaretDragActive = false;
        __ksControlCaretAnchor = null;
        __ksCaretDragOrigin = null;
      }

      if (
        eventType === "mousedown" &&
        !defaultPrevented &&
        isRangeInput(targetEl) &&
        !targetEl.disabled
      ) {
        __ksRangeDrag = { el: targetEl, changed: false };
        if (applyRangeFromX(targetEl, clientX)) __ksRangeDrag.changed = true;
      }

      if (eventType === "wheel" && !defaultPrevented) {
        const dx = event.deltaX || 0;
        const dy = event.deltaY || 0;
        const wheelBridge = ksInternals.scrollByWheel;
        let bridgeAvailable = false;
        if (typeof wheelBridge === "function" && targetEl && typeof targetEl._id === "number") {
          bridgeAvailable = true;
          try {
            wheelBridge(targetEl._id, dx, dy);
          } catch {
            bridgeAvailable = false;
          }
        }
        if (!bridgeAvailable) {
          try {
            scrollBy(dx, dy);
          } catch {}
        }
      }

      if (isCheckableTarget) {
        if (defaultPrevented) {
          setCheckedRaw(targetEl, previousCheckedState);
        } else {
          try {
            const inputEv = new (shimEventCtor("InputEvent"))("input", {
              bubbles: true,
              cancelable: false,
            });
            __ks_dispatchTrusted(targetEl, inputEv);
          } catch {}
          try {
            const changeEv = new (shimEventCtor("Event"))("change", {
              bubbles: true,
              cancelable: false,
            });
            __ks_dispatchTrusted(targetEl, changeEv);
          } catch {}
        }
      }

      if (eventType === "click" && !defaultPrevented && targetEl) {
        try {
          const activationNavigation = buttonActivationNavigation(targetEl);
          if (activationNavigation) navigateTo = activationNavigation;
        } catch (err) {
          console.error("[kitesurf] button activation failed", err);
        }
      }

      // CDP clicks bypass Element.click(); the shim owns forwarding without exposing a page-global
      // hook or trusting a page-provided isTrusted property.
      if (eventType === "click" && !defaultPrevented && targetEl) {
        try {
          __ks_activateLabel?.(targetEl, event);
        } catch (err) {
          console.error("[kitesurf] label activation failed", err);
        }
      }

      if (eventType === "click" && !defaultPrevented && targetEl) {
        try {
          let sel: MouseTarget | null | undefined = targetEl;
          while (sel && sel !== state.document && (sel.tagName || "").toUpperCase() !== "SELECT") {
            sel = sel.parentNode;
          }
          const toggle = ksInternals.toggleSelectDropdown;
          if (
            sel &&
            (sel.tagName || "").toUpperCase() === "SELECT" &&
            typeof toggle === "function"
          ) {
            toggle(sel);
          }
        } catch (err) {
          console.error("[kitesurf] select dropdown toggle failed", err);
        }
      }

      if (eventType === "click" && !defaultPrevented && targetEl) {
        try {
          toggleDetailsFromSummary(targetEl);
        } catch (err) {
          console.error("[kitesurf] details toggle failed", err);
        }
      }

      if (eventType === "click" && !defaultPrevented && targetEl && targetEl !== state.document) {
        const navigation = activateAnchorNavigation(targetEl, clientX, clientY);
        if (navigation?.kind === "hash") {
          hashNavigateTo = navigation.url;
        } else if (navigation?.kind === "navigate") {
          navigateTo = navigation.url;
          navigateReferrerPolicy = navigation.referrerPolicy ?? "";
        }
      }
    } catch (err) {
      console.error("[kitesurf] Input.dispatchMouseEvent failed", err);
    } finally {
      const nav = takePendingSubmitNav();
      if (nav && typeof nav.url === "string") {
        if (typeof nav.postData === "string") navigatePost = nav;
        else if (!navigateTo) navigateTo = nav.url;
      }
    }
    return {
      console: drainConsole(),
      cookieWrites: state.drainCookieWrites(),
      cdpMutations: drainCdpMutations(),
      defaultPrevented,
      navigateTo,
      ...(navigateReferrerPolicy ? { navigateReferrerPolicy } : {}),
      navigatePost,
      hashNavigateTo,
    };
  }

  async dispatchKeyEvent(type: string, init: KeyEventInit): Promise<KeyDispatchReply> {
    const KeyboardEventConstructor:
      | BuildDocumentResult["Event"]
      | BuildDocumentResult["KeyboardEvent"]
      | undefined = ksEventCtors.KeyboardEvent || ksEventCtors.Event;
    if (!state.document || typeof KeyboardEventConstructor !== "function") {
      return {
        console: drainConsole(),
        cookieWrites: state.drainCookieWrites(),
        cdpMutations: drainCdpMutations(),
        defaultPrevented: false,
      };
    }
    if (type === "keydown" || type === "keyup") __ksSuppressChar = false; // a new key, as Blink
    if (type === "keypress" && __ksSuppressChar) {
      __ksSuppressChar = false; // one keydown's: left set, every later bare char was dropped
      return {
        console: drainConsole(),
        cookieWrites: state.drainCookieWrites(),
        cdpMutations: drainCdpMutations(),
        defaultPrevented: true,
      };
    }
    let defaultPrevented = false;
    let navigateTo: string | null = null;
    let navigatePost: ReturnType<typeof takePendingSubmitNav> = null;
    const internalState = getInternalState();
    internalState.dispatchingUserEvent = true;
    internalState.pendingSubmitNav = null;
    try {
      const eventType = String(type || "keydown");
      const event = new KeyboardEventConstructor(
        eventType,
        eventType === "keypress" ? keypressInit(init) : { ...(init || {}), composed: true },
      );
      const focused = state.getActiveElement();
      const targetEl =
        focused || state.document.body || state.document.documentElement || state.document;
      const allowed = __ks_dispatchTrusted(targetEl, event);
      defaultPrevented = !allowed;
      if (eventType === "keydown" && defaultPrevented) __ksSuppressChar = true;

      let activated = false;
      // Chrome's Tab moves focus as keydown's default action and then drops the key's "\t", so
      // neither the field it leaves nor the one it reaches takes a tab.
      let tabNavigated = false;
      if (
        eventType === "keydown" &&
        init?.key === "Tab" &&
        !defaultPrevented &&
        !init.altKey &&
        !init.ctrlKey &&
        !init.metaKey
      ) {
        moveTabFocus(!!init.shiftKey);
        tabNavigated = true;
        __ksSuppressChar = true;
      }
      if (eventType === "keydown" && !defaultPrevented) {
        scrollForKey(init?.key || "", init);
      }

      {
        const keyName = init && typeof init.key === "string" ? init.key : "";
        const isSpace = keyName === " " || keyName === "Spacebar";
        if (eventType === "keydown" && isSpace) {
          __ksSpaceArmedTarget =
            !defaultPrevented && focused && isKeyboardActivatable(focused) ? focused : null;
        }
        const activateNow =
          !defaultPrevented &&
          focused &&
          ((eventType === "keydown" && keyName === "Enter" && isKeyboardActivatable(focused)) ||
            (eventType === "keyup" && isSpace && __ksSpaceArmedTarget === focused));
        if (eventType === "keyup" && isSpace) __ksSpaceArmedTarget = null;
        if (activateNow) {
          try {
            focused.click?.();
          } catch {}
        }
        // An Enter that activated a link or button was handled by its keydown, so Chrome sends
        // no keypress for it and drops a char event that follows.
        if (activateNow && eventType === "keydown") {
          activated = true;
          __ksSuppressChar = true;
        }
      }

      const text = typeof init?.text === "string" ? init.text : "";
      const key = typeof init?.key === "string" ? init.key : "";
      const shortcut = !!init?.metaKey || (!!init?.ctrlKey && !init?.altKey);
      const typesText = text !== "" && !shortcut && !tabNavigated && !activated;
      if (
        eventType === "keydown" &&
        !defaultPrevented &&
        (key === "Backspace" || key === "Delete")
      ) {
        const editHost = typingHostOf(focused);
        if (editHost) {
          editContentEditable(
            editHost,
            key === "Backspace" ? "deleteContentBackward" : "deleteContentForward",
            null,
            __ks_dispatchTrusted,
          );
        } else if (isTextEntryControl(focused)) {
          deleteInTextControl(focused, key === "Delete");
        }
      }
      // A keydown that carries text gets its keypress at whatever its handlers left focused.
      // The text entry, and Enter's submission, then follow unless the page cancels that keypress.
      if (eventType === "keydown" && !defaultPrevented && typesText) {
        const charFocus = state.getActiveElement();
        const charTarget =
          charFocus || state.document.body || state.document.documentElement || state.document;
        if (
          !__ks_dispatchTrusted(
            charTarget,
            new KeyboardEventConstructor("keypress", keypressInit(init)),
          )
        ) {
          defaultPrevented = true;
        } else {
          navigateTo = enterKeyText(charFocus, text, !!init.shiftKey);
        }
      } else if (eventType === "keypress" && !defaultPrevented && typesText) {
        navigateTo = enterKeyText(focused, text, !!init.shiftKey);
      }
      if (focused && !defaultPrevented && eventType === "keydown" && focused.tagName === "SELECT") {
        handleSelectKeyDown(focused, init || {}, KeyboardEventConstructor);
      }
    } catch (err) {
      console.error("[kitesurf] Input.dispatchKeyEvent failed", err);
    } finally {
      const nav = takePendingSubmitNav();
      if (nav && typeof nav.url === "string") {
        if (typeof nav.postData === "string") navigatePost = nav;
        else if (!navigateTo) navigateTo = nav.url;
      }
    }
    return {
      console: drainConsole(),
      cookieWrites: state.drainCookieWrites(),
      cdpMutations: drainCdpMutations(),
      defaultPrevented,
      navigateTo,
      navigatePost,
    };
  }

  async insertText(text: string): Promise<KeyDispatchReply> {
    let navigateTo: string | null = null;
    let navigatePost: ReturnType<typeof takePendingSubmitNav> = null;
    if (state.document && typeof text === "string") {
      const internalState = getInternalState();
      internalState.dispatchingUserEvent = true;
      internalState.pendingSubmitNav = null;
      try {
        insertTextAtFocus(text);
      } catch (err) {
        console.error("[kitesurf] Input.insertText failed", err);
      } finally {
        const nav = takePendingSubmitNav();
        if (nav && typeof nav.url === "string") {
          if (typeof nav.postData === "string") navigatePost = nav;
          else navigateTo = nav.url;
        }
      }
    }
    return {
      console: drainConsole(),
      cookieWrites: state.drainCookieWrites(),
      cdpMutations: drainCdpMutations(),
      defaultPrevented: false,
      navigateTo,
      navigatePost,
    };
  }

  queryDom<M extends QueryDomMethod>(method: M, args: QueryDomArgs<M>): Promise<QueryDomResult<M>>;
  async queryDom(
    method: QueryDomMethod,
    args: Record<string, unknown> | undefined,
  ): Promise<QueryDomResult<QueryDomMethod>> {
    if (method === "setFrameContext") {
      const parentOrigin = String(args?.parentOrigin ?? "");
      getInternalState().frameContext = { parentOrigin };
      return { ok: true } satisfies QueryDomResult<"setFrameContext">;
    }
    requireQueryDomDocument(state);
    const queryArgs = args || {};
    switch (method) {
      case "getDocument":
      case "nodeSubtree":
      case "getOuterHTMLAndSeq":
        return queryDomDocumentRead(state, method, queryArgs);
      case "getOuterHTML":
        return queryDomOuterHTML(state, queryArgs);
      case "querySelector":
      case "querySelectorAll":
      case "matchSelectorList":
        return queryDomSelectorRead(state, method, queryArgs);
      case "getAncestorElementIds":
        return queryDomAncestorElementIds(state, queryArgs);
      case "nodeAncestors":
        return queryDomNodeAncestors(state, queryArgs);
      case "childNodeLists":
        return queryDomChildNodeLists(state, queryArgs);
      case "parseStyleSheet":
        return queryDomParseStylesheet(queryArgs);
      case "enumerateStyleSheets":
        return queryDomEnumerateStyleSheets(state);
      case "getSceneStats":
        return queryDomSceneStats();
      case "pumpTasks":
        return queryDomPumpTasks(queryArgs);
      case "recordScene":
        return queryDomRecordScene(state, queryArgs);
      case "getFontUrlData":
        return queryDomGetFontUrlData(queryArgs);
      case "getPaintResources":
        return queryDomGetPaintResources(state, queryArgs);
      case "recordPdfScenes":
        return queryDomRecordPdfScenes(queryArgs);
      case "getComputedStyle":
      case "getRect":
      case "elementFromPoint":
        return queryDomPaintGeometry(method, queryArgs);
      case "notRenderedNodeIds":
        return queryDomNotRenderedNodeIds(queryArgs);
      case "accessibilityTree":
        return queryDomAccessibilityTree(state, queryArgs);
      case "formStateSnapshot":
      case "setControlValueAsUser":
        return queryDomFormState(state, method, queryArgs);
      case "setViewport":
        return queryDomSetViewport(state, queryArgs);
      case "setMediaType":
        return queryDomSetMediaType(state, queryArgs);
      case "setScriptExecutionDisabled": {
        const nextDisabled = queryArgs.disabled === true;
        const wasDisabled = state.scriptExecutionDisabled;
        state.scriptExecutionDisabled = nextDisabled;
        if (wasDisabled && !nextDisabled) {
          resetInlineHandlerHydration();
          resumePausedIntervals();
        }
        return {
          ok: true,
          disabled: state.scriptExecutionDisabled,
        } satisfies QueryDomResult<"setScriptExecutionDisabled">;
      }
      case "setSuppressBackgrounds":
        return queryDomSetSuppressBackgrounds(queryArgs);
      case "awaitPendingResources":
        return await queryDomAwaitPendingResources(state, queryArgs);
      case "pageBoxJson":
      case "setLayoutMode":
      case "getLayoutMode":
      case "setCdpDomActive":
        return queryDomLayoutSettings(state, method, queryArgs);
      case "layoutMetrics": {
        // One layout walk for both axes; documentScrollSize falls back to
        // the viewport when there is no paint DOM.
        const content = documentScrollSize();
        return {
          viewportWidth: state.paintViewportW,
          viewportHeight: state.paintViewportH,
          scrollX: state.scrollX,
          scrollY: state.scrollY,
          contentWidth: content.width,
          contentHeight: content.height,
        } satisfies QueryDomResult<"layoutMetrics">;
      }
      case "describeNode":
      case "resolveNode":
      case "getAttributes":
      case "focus":
        return queryDomNodeHandle(state, method, queryArgs);
      case "scrollIntoViewIfNeeded":
        return queryDomScrollIntoView(queryArgs);
      case "hasPendingCriticalResources":
        return queryDomHasPendingCriticalResources(state);
      case "getMemoryStats":
        return queryDomMemoryStats(queryArgs);
      case "boaForceCollect":
      case "getFontFaces":
      case "getMemprofDump":
      case "resetMemprof":
        return queryDomDiagnostics(method);
      case "webmcpGetTools":
      case "webmcpStopWatchingTools":
      case "webmcpCancelTool":
        return queryDomWebMcpRead(method, queryArgs);
      case "webmcpCallTool":
        return await queryDomWebMcpCall(queryArgs);
      case "getPageState":
        return queryDomPageState();
      case "markPaintDamage":
      case "paintDamageSince":
        return queryDomPaintDamage(method, queryArgs);
      default:
        return {};
    }
  }
}

type QueryDomActiveState = typeof state & { dom: DomHandle };

// The whole tree, shadow roots included, unless the caller passes CDP's depth and pierce.
function subtreeArgs(queryArgs: Record<string, unknown>): { depth: number; pierce: boolean } {
  const depth = typeof queryArgs.depth === "number" ? queryArgs.depth : -1;
  const pierce = typeof queryArgs.pierce === "boolean" ? queryArgs.pierce : depth < 0;
  return { depth, pierce };
}

function queryDomNodeAncestors(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"nodeAncestors"> {
  const ids = Array.isArray(queryArgs.nodeIds) ? queryArgs.nodeIds : [];
  const seen = new Set<number>();
  const ancestorIds: number[] = [];
  for (const id of ids) {
    if (typeof id !== "number") continue;
    // Walk up to the first ancestor already listed, then list the new ones top-down.
    const chain = ancestorChain(pageState.dom, id, seen);
    for (let i = chain.length - 1; i >= 0; i--) ancestorIds.push(chain[i]);
  }
  return { ancestorIds } satisfies QueryDomResult<"nodeAncestors">;
}

// Collects the ancestors of `nodeId` that `seen` does not hold yet, nearest first.
function ancestorChain(
  dom: QueryDomActiveState["dom"],
  nodeId: number,
  seen: Set<number>,
): number[] {
  const chain: number[] = [];
  let current = nodeId;
  for (;;) {
    let parent: number;
    try {
      parent = dom.parentId(current);
    } catch {
      break;
    }
    if (typeof parent !== "number" || parent < 0 || seen.has(parent)) break;
    seen.add(parent);
    chain.push(parent);
    current = parent;
  }
  return chain;
}

function queryDomChildNodeLists(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"childNodeLists"> {
  const ids = Array.isArray(queryArgs.nodeIds) ? queryArgs.nodeIds : [];
  const { depth, pierce } = subtreeArgs(queryArgs);
  const lists: QueryDomResult<"childNodeLists">["lists"] = [];
  // One reply carries every parent's list, so the transport budget applies to their sum: a batch of
  // individually acceptable lists could otherwise be many times the cap. Measure before
  // serializing; an over-budget parent is left out and the client can request it on its own.
  const budget = pageState.dom.subtreeBudgetBytes();
  let total = 0;
  for (const id of ids) {
    if (typeof id !== "number") continue;
    const bytes = pageState.dom.nodeSubtreeBytes(id, depth, pierce);
    if (bytes > budget) continue;
    if (total + bytes > budget) break;
    total += bytes;
    // The children at `depth` are the node's own subtree one level deeper.
    const node = sanitizeCdpNodeTree(pageState.dom.nodeSubtree(id, depth, pierce));
    if (node) lists.push({ parentId: id, nodes: node.children ?? [] });
  }
  return { lists } satisfies QueryDomResult<"childNodeLists">;
}

function requireQueryDomDocument(
  pageState: typeof state,
): asserts pageState is QueryDomActiveState {
  if (!pageState.dom) throw new Error("PageScript: no document loaded");
}

type QueryDomDocumentReadMethod = Extract<
  QueryDomMethod,
  "getDocument" | "nodeSubtree" | "getOuterHTMLAndSeq"
>;

function queryDomDocumentRead(
  pageState: QueryDomActiveState,
  method: QueryDomDocumentReadMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomDocumentReadMethod> {
  switch (method) {
    case "getDocument": {
      // Read stamps bracket the synchronous DOM read with the mutation sequence.
      const before = getInternalState().mutationSeq | 0;
      const { depth, pierce } = subtreeArgs(queryArgs);
      const budgetError = pageState.dom.documentBudgetError(depth, pierce);
      if (budgetError) return { budgetError } satisfies QueryDomResult<"getDocument">;
      const root = sanitizeCdpNodeTree(pageState.dom.getDocument(depth, pierce)) ?? undefined;
      return {
        root,
        ...(queryArgs.includeReadStamp === true
          ? {
              readStamp: {
                before,
                after: getInternalState().mutationSeq | 0,
                complete: true,
              },
            }
          : {}),
      } satisfies QueryDomResult<"getDocument">;
    }
    case "nodeSubtree": {
      const id = numericNodeId(queryArgs);
      if (id == null) return { node: null } satisfies QueryDomResult<"nodeSubtree">;
      try {
        const { depth, pierce } = subtreeArgs(queryArgs);
        const budgetError = pageState.dom.nodeSubtreeBudgetError(id, depth, pierce);
        if (budgetError) return { budgetError } satisfies QueryDomResult<"nodeSubtree">;
        const subtree = pageState.dom.nodeSubtree(id, depth, pierce);
        return {
          node: sanitizeCdpNodeTree(subtree) || null,
        } satisfies QueryDomResult<"nodeSubtree">;
      } catch {
        return { node: null } satisfies QueryDomResult<"nodeSubtree">;
      }
    }
    case "getOuterHTMLAndSeq": {
      let outerHTML = "";
      try {
        outerHTML = pageState.dom.snapshotHTML(0);
      } catch {}
      const seq = getInternalState().mutationSeq | 0;
      return {
        outerHTML,
        seq,
        scrollX: state.scrollX,
        scrollY: state.scrollY,
      } satisfies QueryDomResult<"getOuterHTMLAndSeq">;
    }
  }
}

function queryDomOuterHTML(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"getOuterHTML"> {
  const id = numericNodeId(queryArgs) ?? 0;
  const { marker, doctype } = outerHtmlMarkup(id, queryArgs);
  // Let a serialization failure reach the CDP caller; empty output reads as an empty page.
  const dom = pageState.dom;
  // The live stream is the default; `snapshot` serializes one tree before streaming it.
  const stream = queryArgs.snapshot === true ? undefined : dom.outerHTMLStream(id, marker, doctype);
  if (stream) {
    return outerHtmlResult(stream, () => {
      // A navigate or unload frees `dom`, and this stream is pulled long after the read returns.
      // End it instead of entering wasm through a freed handle, so the engine's snapshot retry
      // takes over.
      if (pageState.dom !== dom) return new Uint8Array(0);
      return stream.nextChunk(dom, OUTER_HTML_CHUNK_BYTES);
    });
  }
  const bytes = dom.outerHTMLBytes(id, marker, doctype);
  return outerHtmlResult(bytes, () => bytes.nextChunk(OUTER_HTML_CHUNK_BYTES));
}

/** The synthetic doctype marker to strip, and the source doctype to restore, for this read. */
function outerHtmlMarkup(
  id: number,
  queryArgs: Record<string, unknown>,
): { marker: string; doctype: string } {
  const sourceDoctype =
    state.document?.doctype?.parentNode === state.document ? state.sourceDoctype : null;
  const marker = id === 0 && state.sourceDoctype ? `<!--${state.sourceDoctype.marker}-->` : "";
  const doctype =
    id === 0 && queryArgs.includeDoctype === true && sourceDoctype ? sourceDoctype.markup : "";
  return { marker, doctype };
}

function outerHtmlResult(
  source: { readonly byteLength: number; free(): void },
  nextChunk: () => Uint8Array,
): QueryDomResult<"getOuterHTML"> {
  return {
    byteLength: source.byteLength,
    outerHTMLUtf8: byteStream(source, nextChunk),
  } satisfies QueryDomResult<"getOuterHTML">;
}

function byteStream(
  source: { free(): void },
  nextChunk: () => Uint8Array,
): ReadableStream<Uint8Array> {
  let freed = false;
  const release = () => {
    if (freed) return;
    freed = true;
    source.free();
  };
  return new ReadableStream({
    type: "bytes",
    pull(controller) {
      let chunk: Uint8Array;
      try {
        chunk = nextChunk();
      } catch (error) {
        release();
        throw error;
      }
      if (chunk.byteLength > 0) {
        controller.enqueue(chunk);
        return;
      }
      release();
      controller.close();
    },
    cancel: release,
  });
}

// Small next to the isolate limit, large enough that a long page needs few RPC stream writes.
const OUTER_HTML_CHUNK_BYTES = 256 * 1024;

type QueryDomSelectorReadMethod = Extract<
  QueryDomMethod,
  "querySelector" | "querySelectorAll" | "matchSelectorList"
>;

function queryDomSelectorRead(
  pageState: QueryDomActiveState,
  method: QueryDomSelectorReadMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomSelectorReadMethod> {
  switch (method) {
    case "querySelector": {
      const selector = String(queryArgs.selector || "");
      try {
        const id = pageState.dom.querySelector(selector);
        return { nodeId: id < 0 ? 0 : id } satisfies QueryDomResult<"querySelector">;
      } catch (err) {
        return { nodeId: 0, error: String(err) } satisfies QueryDomResult<"querySelector">;
      }
    }
    case "querySelectorAll": {
      const selector = String(queryArgs.selector || "");
      try {
        const ids = pageState.dom.querySelectorAll(selector);
        return {
          nodeIds: Array.from(ids).filter((n): n is number => typeof n === "number" && n >= 0),
        } satisfies QueryDomResult<"querySelectorAll">;
      } catch (err) {
        return { nodeIds: [], error: String(err) } satisfies QueryDomResult<"querySelectorAll">;
      }
    }
    case "matchSelectorList": {
      const nodeId = numericNodeId(queryArgs);
      if (nodeId == null) return { matches: [] } satisfies QueryDomResult<"matchSelectorList">;
      // The list can come from a sheet the page cannot read, so it is never coerced or split by
      // a function the page can replace.
      const listText = queryArgs.selectorListText;
      if (typeof listText !== "string") {
        return { matches: [] } satisfies QueryDomResult<"matchSelectorList">;
      }
      const selectors = splitSelectorList(listText);
      const matches: number[] = [];
      for (let i = 0; i < selectors.length; i++) {
        const sel = trimSelector(selectors[i]);
        if (!sel) continue;
        try {
          const selectorBytes = encodeSelectorBytes(sel);
          if (nativeApply(nativeMatchesInSubtreeBytes, pageState.dom, [nodeId, selectorBytes])) {
            matches.push(i);
          }
        } catch {}
      }
      return { matches } satisfies QueryDomResult<"matchSelectorList">;
    }
  }
}

function queryDomAncestorElementIds(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"getAncestorElementIds"> {
  const id = numericNodeId(queryArgs);
  if (id == null) return { ancestorIds: [] } satisfies QueryDomResult<"getAncestorElementIds">;
  const ancestorIds: number[] = [];
  let currentNodeId = id;
  for (let hops = 0; hops < MAX_ANCESTOR_STYLE_HOPS; hops++) {
    let parent: number;
    try {
      parent = pageState.dom.parentId(currentNodeId);
    } catch {
      break;
    }
    if (typeof parent !== "number" || parent < 0) break;
    let info: { nodeType?: number } | null = null;
    try {
      info = pageState.dom.nodeInfo(parent);
    } catch {}
    if (!info) break;
    if (info.nodeType === 1) ancestorIds.push(parent);
    else if (info.nodeType === 9) break;
    currentNodeId = parent;
  }
  return { ancestorIds } satisfies QueryDomResult<"getAncestorElementIds">;
}

function queryDomParseStylesheet(
  queryArgs: Record<string, unknown>,
): QueryDomResult<"parseStyleSheet"> {
  const text = String(queryArgs.text || "");
  try {
    const sheet = ks_parse_stylesheet_structured(text);
    return { sheet } satisfies QueryDomResult<"parseStyleSheet">;
  } catch (err) {
    return {
      sheet: { rules: [] },
      error: String(err),
    } satisfies QueryDomResult<"parseStyleSheet">;
  }
}

type QueryDomEnumeratedStyleSheets = NonNullable<QueryDomResult<"enumerateStyleSheets">["sheets"]>;

function queryDomEnumerateStyleSheets(
  pageState: QueryDomActiveState,
): QueryDomResult<"enumerateStyleSheets"> {
  try {
    const sheets: QueryDomEnumeratedStyleSheets = [];
    if (uaStylesheetText === undefined) {
      try {
        uaStylesheetText = ks_ua_stylesheet();
      } catch {
        uaStylesheetText = "";
      }
    }
    const uaText = uaStylesheetText;
    if (uaText.length > 0) {
      sheets.push({
        ownerNodeId: -1,
        text: uaText,
        isInline: false,
        origin: "user-agent",
      });
    }
    appendInlineStyleSheets(pageState, sheets);
    appendLinkedStyleSheets(pageState, sheets);
    return { sheets } satisfies QueryDomResult<"enumerateStyleSheets">;
  } catch (err) {
    return {
      sheets: [],
      error: String(err),
    } satisfies QueryDomResult<"enumerateStyleSheets">;
  }
}

function appendInlineStyleSheets(
  pageState: QueryDomActiveState,
  sheets: QueryDomEnumeratedStyleSheets,
): void {
  const styleIds = pageState.dom.querySelectorAll("style");
  for (const id of Array.from(styleIds)) {
    if (typeof id !== "number" || id < 0) continue;
    let text = "";
    try {
      text = pageState.dom.textContent(id) || "";
    } catch {}
    sheets.push({ ownerNodeId: id, text, isInline: true });
  }
}

function appendLinkedStyleSheets(
  pageState: QueryDomActiveState,
  sheets: QueryDomEnumeratedStyleSheets,
): void {
  const linkIds = pageState.dom.querySelectorAll("link[rel]");
  for (const id of Array.from(linkIds)) {
    if (typeof id !== "number" || id < 0) continue;
    let attrs: unknown[] | undefined;
    try {
      attrs = attributesFromNodeInfo(pageState.dom.nodeInfo(id));
    } catch {}
    if (!attrs) continue;
    const href = stylesheetHref(attrs);
    if (!href) continue;
    // Rust's requested URL keys the cached text; a link it has not requested yet resolves here.
    let resolvedUrl = pageState.dom.linkedStylesheetURL(id) ?? "";
    if (!resolvedUrl) {
      try {
        resolvedUrl = new URL(href, pageState.dom.documentBaseURL() || "about:blank").href;
      } catch {
        continue;
      }
    }
    const cached = resourceCacheStyles.get(resolvedUrl) ?? "";
    sheets.push({
      ownerNodeId: id,
      text: cached,
      sourceURL: resolvedUrl,
      isInline: false,
      cors: stylesheetCors.get(resolvedUrl) ?? "pending",
    });
  }
}

function queryDomSceneStats(): QueryDomResult<"getSceneStats"> {
  const recordStartedAt = Date.now();
  const seqNow = getInternalState().mutationSeq | 0;
  const { paint, fresh: isFreshPaint } = takePaintPrep();
  if (!paint) {
    return {
      seq: seqNow,
      error: "ensurePaintDom returned null",
    } satisfies QueryDomResult<"getSceneStats">;
  }
  prepareCachedPaint(paint, isFreshPaint);
  const prepFinishedAt = Date.now();
  let statsJson = "";
  try {
    statsJson = paint.renderSceneStats(state.scrollX, state.scrollY) || "";
  } catch (e) {
    invalidatePaintDom();
    return {
      seq: seqNow,
      error: errorMessage(e),
    } satisfies QueryDomResult<"getSceneStats">;
  }
  const recordFinishedAt = Date.now();
  if (!statsJson) {
    invalidatePaintDom();
    return {
      seq: seqNow,
      error: "renderSceneStats returned empty",
    } satisfies QueryDomResult<"getSceneStats">;
  }
  return {
    seq: getInternalState().mutationSeq | 0,
    scrollX: state.scrollX,
    scrollY: state.scrollY,
    prepMs: prepFinishedAt - recordStartedAt,
    recordMs: recordFinishedAt - prepFinishedAt,
    statsJson,
  } satisfies QueryDomResult<"getSceneStats">;
}

async function queryDomPumpTasks(
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"pumpTasks">> {
  const { frameIntervalMs }: { frameIntervalMs?: unknown } = queryArgs;
  const { pumped, nextRafDelayMs } = await pumpPageTasksAsDriver(frameIntervalMs);
  const seq = getInternalState().mutationSeq | 0;
  const animating = isAnimating();
  const { armWakeAfterSeq: wakeAfter }: { armWakeAfterSeq?: unknown } = queryArgs;
  if (typeof wakeAfter !== "number")
    return {
      seq,
      animating,
      pumped,
      idle: false,
      nextRafDelayMs,
    } satisfies QueryDomResult<"pumpTasks">;
  const idle = seq !== 0 && seq <= wakeAfter && !animating && !hasPendingAnimationFrames();
  armPaintWake(idle ? wakeAfter : null);
  return {
    seq,
    animating,
    pumped,
    idle,
    nextRafDelayMs,
  } satisfies QueryDomResult<"pumpTasks">;
}

interface QueryDomRecordSceneWake {
  armWake: boolean;
  pumped: number;
  pumpMs: number;
  nextRafDelayMs: number | undefined;
  seqNow: number;
  sinceSeq: number | null;
}

interface QueryDomRecordSceneContext {
  pageState: QueryDomActiveState;
  queryArgs: Record<string, unknown>;
  wake: QueryDomRecordSceneWake;
  internalState: ReturnType<typeof getInternalState>;
  epochDamageSize: number;
  epochLayoutDirty: boolean;
  rawImages: boolean;
  omitBg: boolean;
  clientWire: boolean;
  allowPartial: boolean;
  baseSeq: number;
  paint: DomHandle;
  clip: ReturnType<typeof readSceneClip>;
  hasClip: boolean;
  documentCrop: boolean;
  scrollDx: number;
  scrollDy: number;
  scrolled: boolean;
  allowScrollShift: boolean;
  partialPlan: ReturnType<typeof planPartialScene>;
}

type QueryDomRecordScenePreparation =
  | { kind: "response"; response: QueryDomResult<"recordScene"> }
  | { kind: "ready"; context: QueryDomRecordSceneContext };

type QueryDomRecordSceneRender =
  | { kind: "response"; response: QueryDomResult<"recordScene"> }
  | {
      kind: "rendered";
      scene: Uint8Array;
      emittedPartial: boolean;
      partialClip: ReturnType<typeof planPartialScene>["partialClip"];
      extraPatches: ScenePatch[];
    };

function armRecordSceneIdleWake(armWake: boolean, seq: number): boolean {
  if (!armWake) return false;
  const idle =
    !isAnimating() &&
    !hasPendingAnimationFrames() &&
    getInternalState().pendingCanvasPushes.size === 0;
  armPaintWake(idle ? seq : null, "scene");
  return idle;
}

function isRecordSceneUnchanged(wake: QueryDomRecordSceneWake): boolean {
  return (
    wake.sinceSeq !== null &&
    wake.seqNow <= wake.sinceSeq &&
    wake.seqNow !== 0 &&
    state.scrollX === state.lastRecordScrollX &&
    state.scrollY === state.lastRecordScrollY &&
    state.paintViewportW === state.lastRecordViewportW &&
    state.paintViewportH === state.lastRecordViewportH &&
    !isAnimating()
  );
}

async function queryDomRecordScene(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"recordScene">> {
  // Scene-stream and screencast wake thresholds are tracked independently.
  const armWake = queryArgs.armWake === true;
  if (typeof queryArgs.armWake === "boolean") armPaintWake(null, "scene");
  let pumped = -1;
  let pumpMs = 0;
  let nextRafDelayMs: number | undefined;
  if (queryArgs.pumpRaf === true) {
    const { frameIntervalMs }: { frameIntervalMs?: unknown } = queryArgs;
    const pumpResult = await pumpPageTasksAsDriver(frameIntervalMs);
    pumped = pumpResult.pumped;
    pumpMs = pumpResult.pumpMs;
    nextRafDelayMs = pumpResult.nextRafDelayMs;
  }
  for (const push of [...getInternalState().pendingCanvasPushes]) push();
  const seqNow = getInternalState().mutationSeq | 0;
  const sinceSeq = typeof queryArgs.sinceSeq === "number" ? queryArgs.sinceSeq | 0 : null;
  const wake = { armWake, pumped, pumpMs, nextRafDelayMs, seqNow, sinceSeq };
  if (isRecordSceneUnchanged(wake)) {
    return {
      unchanged: true,
      seq: seqNow,
      idle: armRecordSceneIdleWake(armWake, seqNow),
      pumped,
      pumpMs,
      nextRafDelayMs,
      scrollX: state.scrollX,
      scrollY: state.scrollY,
    } satisfies QueryDomResult<"recordScene">;
  }
  const preparation = prepareQueryDomRecordScene(pageState, queryArgs, wake);
  if (preparation.kind === "response") return preparation.response;
  const rendered = renderQueryDomScene(preparation.context);
  if (rendered.kind === "response") return rendered.response;
  return finishQueryDomRecordScene(preparation.context, rendered);
}

// A scene stream's first frame of this document, recorded the way the stream records its own so
// that its later records patch this one; it runs no frame callbacks, as no script has run yet.
async function sendEarlyScene(request: { producer?: "client" }): Promise<void> {
  try {
    requireQueryDomDocument(state);
    const reply = await queryDomRecordScene(state, {
      ...(request.producer === "client" ? { producer: "client" } : {}),
      sinceSeq: -1,
      baseSeq: -1,
      allowPartial: false,
      inlineResources: true,
    });
    if (reply.scene && reply.scene.length > 0) {
      sendUpstreamEvent({ event: "kitesurf.earlyScene", params: { reply } });
      // The event leaves the isolate only when the page yields, and the scripts that follow may
      // not yield until they have all run.
      await nativeSleep(0);
    }
  } catch {}
}

function prepareQueryDomRecordScene(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
  wake: QueryDomRecordSceneWake,
): QueryDomRecordScenePreparation {
  const omitBg = queryArgs.omitBackground === true;
  const clientWire = queryArgs.producer === "client";
  const rawImages = queryArgs.images === "raw";
  const internalState = getInternalState();
  const allowPartial = queryArgs.allowPartial === true;
  const baseSeq = typeof queryArgs.baseSeq === "number" ? queryArgs.baseSeq | 0 : -1;
  const epochLayoutDirty = !!internalState.layoutDirtySinceRecord;
  const epochDamage = internalState.damageNodes;
  const epochDamageSize = epochDamage.size;
  // An interleaved scene record can invalidate the renderer's base sequence.
  const epochBase = internalState.lastRecordSeq | 0;
  const { paint, fresh: isFreshPaint } = takePaintPrep();
  if (!paint) {
    return {
      kind: "response",
      response: {
        scene: new Uint8Array(0),
        seq: wake.seqNow,
        error: "ensurePaintDom returned null (serialize/parse failed)",
        scrollX: state.scrollX,
        scrollY: state.scrollY,
      } satisfies QueryDomResult<"recordScene">,
    };
  }
  prepareCachedPaint(paint, isFreshPaint);
  const clip = readSceneClip(queryArgs.clip);
  const hasClip = clip !== null;
  const scrollDx = state.scrollX - state.lastRecordScrollX;
  const scrollDy = state.scrollY - state.lastRecordScrollY;
  const scrolled = scrollDx !== 0 || scrollDy !== 0;
  const allowScrollShift = queryArgs.allowScrollShift === true;
  const partialPlan = planPartialScene({
    paint,
    allowPartial,
    clientWire,
    epochLayoutDirty,
    baseSeq,
    epochBase,
    scrolled,
    allowScrollShift,
    scrollDeltaX: scrollDx,
    scrollDeltaY: scrollDy,
    sinceSeq: wake.sinceSeq,
    hasClip,
    epochDamage,
    viewportWidth: state.paintViewportW || 0,
    viewportHeight: state.paintViewportH || 0,
  });
  const context: QueryDomRecordSceneContext = {
    pageState,
    queryArgs,
    wake,
    internalState,
    epochDamageSize,
    epochLayoutDirty,
    rawImages,
    omitBg,
    clientWire,
    allowPartial,
    baseSeq,
    paint,
    clip,
    hasClip,
    documentCrop: hasClip && queryArgs.documentCrop === true,
    scrollDx,
    scrollDy,
    scrolled,
    allowScrollShift,
    partialPlan,
  };
  const skip = queryDomRecordSceneSkipResult(context);
  if (skip) return { kind: "response", response: skip };
  return { kind: "ready", context };
}

function queryDomRecordSceneSkipResult(
  context: QueryDomRecordSceneContext,
): QueryDomResult<"recordScene"> | null {
  if (context.partialPlan.unchangedReason === "noDamage") {
    return {
      unchanged: true,
      seq: context.wake.seqNow,
      idle: armRecordSceneIdleWake(context.wake.armWake, context.wake.seqNow),
      pumped: context.wake.pumped,
      pumpMs: context.wake.pumpMs,
      nextRafDelayMs: context.wake.nextRafDelayMs,
      scrollX: state.scrollX,
      scrollY: state.scrollY,
    } satisfies QueryDomResult<"recordScene">;
  }
  if (context.partialPlan.unchangedReason === "offscreen") {
    return {
      unchanged: true,
      seq: context.wake.seqNow,
      pumped: context.wake.pumped,
      pumpMs: context.wake.pumpMs,
      nextRafDelayMs: context.wake.nextRafDelayMs,
      scrollX: state.scrollX,
      scrollY: state.scrollY,
    } satisfies QueryDomResult<"recordScene">;
  }
  return null;
}

function renderQueryDomScene(context: QueryDomRecordSceneContext): QueryDomRecordSceneRender {
  const { paint, rawImages, clientWire, hasClip, clip, documentCrop, omitBg } = context;
  let scene: Uint8Array | null = null;
  let emittedPartial = false;
  let partialClip = context.partialPlan.partialClip;
  const extraPatches: ScenePatch[] = [];
  try {
    const memory = coreWasmMemory;
    const renderScene = rawImages
      ? (...args: Parameters<typeof paint.renderSceneRaw>) =>
          renderSceneRawPooled(paint, memory, ...args)
      : paint.renderScene.bind(paint);
    const renderClip = (rawImages ? paint.renderSceneClipRaw : paint.renderSceneClip).bind(paint);
    if (context.partialPlan.scrollClips.length > 0 && !hasClip) {
      const scrollPatchSet = renderScrollScenePatches(
        renderClip,
        context.partialPlan.scrollClips,
        state.scrollX,
        state.scrollY,
        clientWire,
      );
      scene = scrollPatchSet.scene;
      partialClip = scrollPatchSet.partialClip;
      extraPatches.push(...scrollPatchSet.patches);
      emittedPartial = true;
    } else if (partialClip && !hasClip) {
      scene = renderClip(
        partialClip.x,
        partialClip.y,
        Math.min(MAX_SCENE_CLIP_DIMENSION_PX, partialClip.w),
        Math.min(MAX_SCENE_CLIP_DIMENSION_PX, partialClip.h),
        false,
        clientWire,
        false,
      );
      emittedPartial = true;
    } else {
      scene = clip
        ? renderClip(
            Math.floor(clip.x),
            Math.floor(clip.y),
            Math.ceil(clip.width),
            Math.ceil(clip.height),
            omitBg,
            clientWire,
            documentCrop,
          )
        : renderScene(state.scrollX, state.scrollY, 0, 0, omitBg, clientWire);
    }
  } catch (e) {
    invalidatePaintDom();
    reportEngineError("wasm", e, "renderScene threw");
    return {
      kind: "response",
      response: {
        scene: new Uint8Array(0),
        seq: getInternalState().mutationSeq | 0,
        error: errorMessage(e),
        scrollX: state.scrollX,
        scrollY: state.scrollY,
      } satisfies QueryDomResult<"recordScene">,
    };
  }
  if (!scene || scene.length === 0) {
    invalidatePaintDom();
    reportEngineError("wasm", new Error("renderScene returned empty"));
    return {
      kind: "response",
      response: {
        scene: new Uint8Array(0),
        seq: getInternalState().mutationSeq | 0,
        error: "renderScene returned empty",
        scrollX: state.scrollX,
        scrollY: state.scrollY,
      } satisfies QueryDomResult<"recordScene">,
    };
  }
  return { kind: "rendered", scene, emittedPartial, partialClip, extraPatches };
}

function finishQueryDomRecordScene(
  context: QueryDomRecordSceneContext,
  rendered: Extract<QueryDomRecordSceneRender, { kind: "rendered" }>,
): QueryDomResult<"recordScene"> {
  const { internalState, paint } = context;
  const { scene } = rendered;
  const { inkIds, inkNow, pinnedNow } = context.partialPlan;
  const { allowPartial, allowScrollShift, scrolled } = context;
  const outSeq = getInternalState().mutationSeq | 0;
  internalState.damageNodes.clear();
  internalState.layoutDirtySinceRecord = false;
  internalState.lastRecordSeq = outSeq;
  for (const id of inkIds) {
    if (inkRects.size >= MAX_TRACKED_INK_RECTS) break;
    if (!inkRects.has(id)) inkRects.set(id, []);
  }
  for (const id of inkRects.keys()) {
    const rect = inkNow.get(id) ?? readInkRect(paint, id);
    if (rect) inkRects.set(id, rect);
    else inkRects.delete(id);
  }
  pinnedAtRecord =
    allowPartial && allowScrollShift && scrolled
      ? (pinnedNow ?? readPinnedRects(paint))
      : undefined;
  state.lastRecordScrollX = state.scrollX;
  state.lastRecordScrollY = state.scrollY;
  state.lastRecordViewportW = state.paintViewportW;
  state.lastRecordViewportH = state.paintViewportH;
  recheckIntersectionObservers("layout");
  const resourceBatch = inlineQueryDomSceneResources(context, scene);
  return queryDomRecordSceneResponse(context, rendered, outSeq, resourceBatch);
}

function inlineQueryDomSceneResources(
  context: QueryDomRecordSceneContext,
  scene: Uint8Array,
): Uint8Array | null {
  const { queryArgs, paint } = context;
  let resourceBatch: Uint8Array | null = null;
  const inlineResources = queryArgs.inlineResources === true;
  if (inlineResources && typeof paint.renderSceneInlineResources === "function") {
    try {
      const inlineResourceBatch = paint.renderSceneInlineResources(
        scene,
        resourceHashes(queryArgs.haveImages),
        resourceHashes(queryArgs.haveFonts),
      );
      const INLINE_RESOURCE_CAP = 4 * 1024 * 1024;
      if (
        inlineResourceBatch &&
        inlineResourceBatch.length > 0 &&
        inlineResourceBatch.length <= INLINE_RESOURCE_CAP
      ) {
        resourceBatch = inlineResourceBatch;
      }
    } catch {}
  }
  return resourceBatch;
}

function queryDomRecordSceneResponse(
  context: QueryDomRecordSceneContext,
  rendered: Extract<QueryDomRecordSceneRender, { kind: "rendered" }>,
  seq: number,
  resourceBatch: Uint8Array | null,
): QueryDomResult<"recordScene"> {
  const { wake, epochDamageSize, epochLayoutDirty, scrolled, scrollDx, scrollDy, baseSeq } =
    context;
  const { scene, emittedPartial, partialClip, extraPatches } = rendered;
  const { skipReason } = context.partialPlan;
  return {
    scene,
    resourceBatch: resourceBatch ?? undefined,
    seq,
    idle: armRecordSceneIdleWake(wake.armWake, seq),
    pumped: wake.pumped,
    pumpMs: wake.pumpMs,
    nextRafDelayMs: wake.nextRafDelayMs,
    partial: emittedPartial,
    clip: emittedPartial ? partialClip : null,
    shift: emittedPartial && scrolled ? { x: -scrollDx, y: -scrollDy } : undefined,
    patches: extraPatches.length > 0 ? extraPatches : undefined,
    baseSeq: emittedPartial ? baseSeq : -1,
    scrollX: state.scrollX,
    scrollY: state.scrollY,
    damageCount: epochDamageSize,
    layoutDirty: epochLayoutDirty,
    skipReason: emittedPartial ? "" : skipReason,
  } satisfies QueryDomResult<"recordScene">;
}

async function queryDomGetFontUrlData(
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"getFontUrlData">> {
  const url = String(queryArgs.url || "") || fontUrlForKey(String(queryArgs.key || ""));
  if (!url) return { bytes: null, error: "no url" } satisfies QueryDomResult<"getFontUrlData">;
  try {
    const bytes = await resolveFontUrlData(url);
    return (
      bytes && bytes.length > 0 ? { bytes } : { bytes: null, error: "unresolvable" }
    ) satisfies QueryDomResult<"getFontUrlData">;
  } catch (e) {
    return {
      bytes: null,
      error: errorMessage(e),
    } satisfies QueryDomResult<"getFontUrlData">;
  }
}

function queryDomGetPaintResources(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"getPaintResources"> {
  const toU8 = (v: unknown) =>
    v instanceof Uint8Array ? v : v instanceof ArrayBuffer ? new Uint8Array(v) : new Uint8Array(0);
  const imageHashes = toU8(queryArgs.imageHashes);
  const fontDataHashes = toU8(queryArgs.fontDataHashes);
  let batch: Uint8Array = new Uint8Array(0);
  try {
    batch = pageState.dom.renderRbiResources(
      new Uint8Array(0),
      new Uint8Array(0),
      imageHashes,
      fontDataHashes,
    );
  } catch (e) {
    return {
      batch,
      error: errorMessage(e),
    } satisfies QueryDomResult<"getPaintResources">;
  }
  return { batch } satisfies QueryDomResult<"getPaintResources">;
}

function queryDomHasPendingCriticalResources(
  pageState: QueryDomActiveState,
): QueryDomResult<"hasPendingCriticalResources"> {
  try {
    return {
      pending: !!pageState.dom.hasPendingCriticalResources(),
    } satisfies QueryDomResult<"hasPendingCriticalResources">;
  } catch {
    return {
      pending: false,
      error: "unavailable",
    } satisfies QueryDomResult<"hasPendingCriticalResources">;
  }
}

async function queryDomRecordPdfScenes(
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"recordPdfScenes">> {
  const DEFAULT_PDF_PAPER_WIDTH_CSS_PX = 816;
  const DEFAULT_PDF_PAPER_HEIGHT_CSS_PX = 1056;
  const paperWidth = readPdfPaperSize(queryArgs.width, DEFAULT_PDF_PAPER_WIDTH_CSS_PX);
  const paperHeight = readPdfPaperSize(queryArgs.height, DEFAULT_PDF_PAPER_HEIGHT_CSS_PX);

  let releaseGates: (() => void) | null = null;
  let source: ReturnType<DomHandle["startPdfSceneStream"]> | null = null;
  let handedToStream = false;

  try {
    const gates = await acquirePdfStreamGates();
    releaseGates = gates;

    const { paint, fresh: isFreshPaint } = takePaintPrep();
    if (!paint) {
      return { error: "ensurePaintDom returned null" } satisfies QueryDomResult<"recordPdfScenes">;
    }
    prepareCachedPaint(paint, isFreshPaint);
    if (typeof paint.startPdfSceneStream !== "function") {
      return {
        error: "startPdfSceneStream not exported",
      } satisfies QueryDomResult<"recordPdfScenes">;
    }

    const sceneSource = paint.startPdfSceneStream(
      paperWidth,
      paperHeight,
      readPdfMargin(queryArgs.marginTop),
      readPdfMargin(queryArgs.marginRight),
      readPdfMargin(queryArgs.marginBottom),
      readPdfMargin(queryArgs.marginLeft),
    );
    source = sceneSource;
    if (!sceneSource || sceneSource.pageCount === 0) {
      return { error: "empty pdf scene stream" } satisfies QueryDomResult<"recordPdfScenes">;
    }

    const paintSnapshot = capturePdfPaintSnapshot(paint);
    const pages = pdfScenePages(
      sceneSource,
      () => sceneSource.nextPage(paint),
      () => assertPdfPaintUnchanged(paintSnapshot),
      invalidatePaintDom,
      gates,
    );
    handedToStream = true;
    return { pages, pageCount: sceneSource.pageCount } satisfies QueryDomResult<"recordPdfScenes">;
  } catch (e) {
    invalidatePaintDom();
    return { error: errorMessage(e) } satisfies QueryDomResult<"recordPdfScenes">;
  } finally {
    // The stream owns the source and the gates once it starts; otherwise they end here.
    if (!handedToStream) {
      try {
        source?.free();
      } catch {}
      releaseGates?.();
    }
  }
}

async function acquirePdfStreamGates(): Promise<() => void> {
  const releasePageTasks = await pausePageTaskPump();
  const releaseFrameBitmaps = frameBitmapDeliveryGate.hold();
  return () => {
    releaseFrameBitmaps();
    releasePageTasks();
  };
}

type PdfPaintSnapshot = {
  paint: DomHandle;
  revision: number;
  viewportW: number;
  viewportH: number;
  media: typeof state.currentMediaType;
  scrollX: number;
  scrollY: number;
};

function capturePdfPaintSnapshot(paint: DomHandle): PdfPaintSnapshot {
  return {
    paint,
    // setInputText calls bumpMutationSeq(), so this covers form-control editor text too.
    revision: cascadeSeq(),
    viewportW: state.paintViewportW,
    viewportH: state.paintViewportH,
    media: state.currentMediaType,
    scrollX: state.scrollX,
    scrollY: state.scrollY,
  };
}

// The page stream renders page by page across turns, so the document must not move underneath it.
function assertPdfPaintUnchanged(snapshot: PdfPaintSnapshot): void {
  if (
    state.dom !== snapshot.paint ||
    state.paintCacheHandle !== snapshot.paint ||
    cascadeSeq() !== snapshot.revision ||
    state.paintViewportW !== snapshot.viewportW ||
    state.paintViewportH !== snapshot.viewportH ||
    state.currentMediaType !== snapshot.media ||
    state.scrollX !== snapshot.scrollX ||
    state.scrollY !== snapshot.scrollY
  ) {
    throw new Error("PDF document changed during scene streaming");
  }
}

function readPdfPaperSize(value: unknown, fallbackPx: number): number {
  return typeof value === "number" && value > 0 ? value | 0 : fallbackPx;
}

function readPdfMargin(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.floor(value) : 0;
}

type QueryDomPaintGeometryMethod = Extract<
  QueryDomMethod,
  "getComputedStyle" | "getRect" | "elementFromPoint"
>;

function queryDomPaintGeometry(
  method: QueryDomPaintGeometryMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomPaintGeometryMethod> {
  switch (method) {
    case "getComputedStyle": {
      const id = numericNodeId(queryArgs);
      if (id == null) return { computedStyle: [] } satisfies QueryDomResult<"getComputedStyle">;
      const props = computedStyleForAuthId(id);
      return {
        computedStyle: (props ?? []).map(({ name, value }) => ({ name, value })),
      } satisfies QueryDomResult<"getComputedStyle">;
    }
    case "getRect": {
      const id = numericNodeId(queryArgs);
      if (id == null) return { rect: null } satisfies QueryDomResult<"getRect">;
      const paint = ensurePaintDom();
      if (!paint) return { rect: null } satisfies QueryDomResult<"getRect">;
      try {
        const range: unknown = paint.getBoundingClientRect(id);
        if (!isWasmBoundingRect(range)) {
          return { rect: null } satisfies QueryDomResult<"getRect">;
        }
        return {
          rect: {
            ...range,
            x: (Number(range.x) || 0) - state.scrollX,
            y: (Number(range.y) || 0) - state.scrollY,
          },
          rects: contentRectsFor(paint, id),
        } satisfies QueryDomResult<"getRect">;
      } catch {
        invalidatePaintDom();
        return { rect: null } satisfies QueryDomResult<"getRect">;
      }
    }
    case "elementFromPoint": {
      const clientX = queryArgs && typeof queryArgs.x === "number" ? queryArgs.x : 0;
      const clientY = queryArgs && typeof queryArgs.y === "number" ? queryArgs.y : 0;
      const paint = ensurePaintDom();
      if (!paint) return { nodeId: -1 } satisfies QueryDomResult<"elementFromPoint">;
      try {
        const id = paint.elementFromPoint(clientX + state.scrollX, clientY + state.scrollY);
        return {
          nodeId: typeof id === "number" && id >= 0 ? id : -1,
        } satisfies QueryDomResult<"elementFromPoint">;
      } catch {
        invalidatePaintDom();
        return { nodeId: -1 } satisfies QueryDomResult<"elementFromPoint">;
      }
    }
  }
}

async function queryDomNotRenderedNodeIds(
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"notRenderedNodeIds">> {
  await awaitDeferredFonts();
  const paint = ensurePaintDom();
  if (!paint)
    return { displayNone: [], invisible: [] } satisfies QueryDomResult<"notRenderedNodeIds">;
  try {
    const before = getInternalState().mutationSeq | 0;
    // Call through DomHandle rather than asserting a local method shape.
    const renderStatus: unknown = paint.notRenderedNodeIds();
    const displayNone =
      isObjectRecord(renderStatus) && isNumberArray(renderStatus.displayNone)
        ? renderStatus.displayNone
        : [];
    const invisible =
      isObjectRecord(renderStatus) && isNumberArray(renderStatus.invisible)
        ? renderStatus.invisible
        : [];
    return {
      displayNone: Array.from(displayNone),
      invisible: Array.from(invisible),
      ...(queryArgs.includeReadStamp === true
        ? {
            readStamp: {
              before,
              after: getInternalState().mutationSeq | 0,
              complete: true,
            },
          }
        : {}),
    } satisfies QueryDomResult<"notRenderedNodeIds">;
  } catch {
    invalidatePaintDom();
    return { displayNone: [], invisible: [] } satisfies QueryDomResult<"notRenderedNodeIds">;
  }
}

// Chrome ignores aria-hidden on the focused element and its ancestors; the tree's builder reads
// the DOM, which does not say where focus is, so it gets the path as the ids it numbers nodes by.
function focusPathNodeIds(): number[] {
  const path: number[] = [];
  let node: unknown = state.getActiveElement();
  try {
    // Counted in steps, not in ids found: a page can give a node no id and itself for a
    // parent, and a walk that waits for ids would never end.
    for (let hops = 0; isObjectRecord(node) && hops < MAX_ANCESTOR_CHAIN_NODES; hops++) {
      if (typeof node._id === "number" && node._id >= 0) path.push(node._id);
      const parent: unknown = node.parentNode ?? (node.nodeType === 11 ? node.host : null);
      if (parent === node) break;
      node = parent;
    }
  } catch {}
  return path;
}

// The events a click fires, as the handler attributes for them: those register their listener
// only when an event first reaches the element, so the page's listener registry misses them.
const ACTIVATION_HANDLER_SELECTOR = [...ACTIVATION_EVENT_TYPES]
  .map((type) => `[on${type}]`)
  .join(",");

// Elements that handle a click themselves, which the tree flags clickable as Chrome's does. A
// handler attribute counts only where the document's policy lets inline handlers compile.
function clickableNodeIds(dom: QueryDomActiveState["dom"]): number[] {
  const ids = new Set(activationListenerNodeIds());
  if (inlineHandlersRun()) {
    try {
      for (const id of dom.querySelectorAll(ACTIVATION_HANDLER_SELECTOR)) if (id >= 0) ids.add(id);
    } catch {} // a poisoned DOM answers no query; the tree then shows listeners only
  }
  return [...ids];
}

async function queryDomAccessibilityTree(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"accessibilityTree">> {
  await awaitDeferredFonts();
  // `unload()` nulls `state.dom` while this await is suspended, so the narrowing above is only a
  // type-level claim; re-read it and capture the handle for the stream's pulls.
  const dom = pageState.dom as QueryDomActiveState["dom"] | null;
  if (!dom) throw new Error("PageScript: no document loaded");
  // A stamped read cannot stream: the mutation sequence must bracket the whole
  // build, and a stream builds lazily as the caller pulls.
  const includeStamp = queryArgs.includeReadStamp === true;
  const before = getInternalState().mutationSeq | 0;
  const visibility = accessibilityVisibility(dom);
  const formState = queryDomFormState(pageState, "formStateSnapshot", {});
  const values = "values" in formState ? formValuesForWire(formState.values) : undefined;
  const serializedFormState = values === undefined ? formState : { ...formState, values };
  const start = dom.accessibilityStream(
    JSON.stringify({
      ...queryArgs,
      ...(includeStamp ? { buffered: true } : {}),
      visibility,
      focusPath: focusPathNodeIds(),
      clickable: clickableNodeIds(dom),
      ...serializedFormState,
    }),
  );
  try {
    const budgetJson = start.budgetError();
    if (budgetJson) return accessibilityBudgetReply(budgetJson);

    const stream = start.takeStream();
    if (stream) {
      return {
        byteLength: stream.byteLength,
        json: byteStream(stream, () =>
          pageState.dom === dom ? stream.nextChunk(dom, OUTER_HTML_CHUNK_BYTES) : new Uint8Array(0),
        ),
      } satisfies QueryDomResult<"accessibilityTree">;
    }

    const bytes = start.takeBytes();
    if (bytes) {
      return {
        byteLength: bytes.byteLength,
        json: byteStream(bytes, () => bytes.nextChunk(OUTER_HTML_CHUNK_BYTES)),
        ...(includeStamp
          ? {
              readStamp: {
                before,
                after: getInternalState().mutationSeq | 0,
                complete: true,
              },
            }
          : {}),
      } satisfies QueryDomResult<"accessibilityTree">;
    }
    throw new Error("accessibility stream returned no result");
  } finally {
    start.free();
  }
}

function accessibilityBudgetReply(json: string): QueryDomResult<"accessibilityTree"> {
  const value: unknown = JSON.parse(json);
  if (
    !isObjectRecord(value) ||
    typeof value.nodes !== "number" ||
    typeof value.bytes !== "number" ||
    typeof value.budget !== "number"
  ) {
    throw new Error("accessibility stream returned an invalid budget error");
  }
  return {
    budgetError: { nodes: value.nodes, bytes: value.bytes, budget: value.budget },
  } satisfies QueryDomResult<"accessibilityTree">;
}

// A lone surrogate cannot travel in JSON text, so such a value goes as its UTF-16 code units and
// Rust re-encodes it.
function formValuesForWire(
  values: FormStateSnapshot["values"],
): Array<[number, string | number[]]> | undefined {
  return values?.map(([id, value]): [number, string | number[]] => [
    id,
    isWellFormedUtf16(value)
      ? value
      : Array.from({ length: value.length }, (_, index) => value.charCodeAt(index)),
  ]);
}

function isWellFormedUtf16(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (index + 1 >= value.length || next < 0xdc00 || next > 0xdfff) return false;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

function accessibilityVisibility(dom: QueryDomActiveState["dom"]): boolean {
  if (dom.layoutMode?.() === "off") return false;
  return ensurePaintDom() !== null;
}

// Parse an explicit numeric `width=<px>` from a `<meta name="viewport">` content
// string, ignoring `device-width` and invalid tokens.
// https://drafts.csswg.org/css-viewport/#viewport-meta
function parseMetaViewportWidth(content: string): number | null {
  for (const part of content.split(/[,;]/)) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim().toLowerCase();
    if (key !== "width") continue;
    const raw = part
      .slice(eq + 1)
      .trim()
      .toLowerCase();
    if (raw === "device-width" || raw === "") continue;
    const parsed = Number.parseFloat(raw);
    if (Number.isFinite(parsed) && parsed >= 1 && parsed <= 10000) {
      return Math.round(parsed);
    }
  }
  return null;
}

// Match engine/src/cdp/viewport.ts limits so a mobile meta viewport cannot grow
// the raster past the engine's side or pixel caps.
const MAX_LAYOUT_VIEWPORT_SIDE = 2560;
const MAX_LAYOUT_VIEWPORT_PIXELS = 2560 * 1440;
const MIN_LAYOUT_VIEWPORT_DIM = 16;

function clampLayoutViewport(w: number, h: number): { width: number; height: number } {
  let width = Math.max(MIN_LAYOUT_VIEWPORT_DIM, Math.min(MAX_LAYOUT_VIEWPORT_SIDE, Math.floor(w)));
  let height = Math.max(MIN_LAYOUT_VIEWPORT_DIM, Math.min(MAX_LAYOUT_VIEWPORT_SIDE, Math.floor(h)));
  const pixels = width * height;
  if (pixels > MAX_LAYOUT_VIEWPORT_PIXELS) {
    const scale = Math.sqrt(MAX_LAYOUT_VIEWPORT_PIXELS / pixels);
    width = Math.max(MIN_LAYOUT_VIEWPORT_DIM, Math.floor(width * scale));
    height = Math.max(MIN_LAYOUT_VIEWPORT_DIM, Math.floor(height * scale));
  }
  return { width, height };
}

function resolveLayoutViewport(
  dom: DomHandle | null,
  deviceWidth: number,
  deviceHeight: number,
  mobile: boolean,
): { width: number; height: number } {
  if (!mobile || !dom) return { width: deviceWidth, height: deviceHeight };
  try {
    const metaId = dom.querySelector('meta[name="viewport" i]');
    if (metaId < 0) return { width: deviceWidth, height: deviceHeight };
    const attrs = dom.attributeList(metaId)?.attributes;
    if (!Array.isArray(attrs)) return { width: deviceWidth, height: deviceHeight };
    let content = "";
    for (let i = 0; i + 1 < attrs.length; i += 2) {
      if (String(attrs[i]).toLowerCase() === "content") {
        content = String(attrs[i + 1] ?? "");
        break;
      }
    }
    if (!content) return { width: deviceWidth, height: deviceHeight };
    const metaWidth = parseMetaViewportWidth(content);
    if (metaWidth === null || metaWidth <= deviceWidth) {
      return { width: deviceWidth, height: deviceHeight };
    }
    const scaledHeight = Math.max(
      deviceHeight,
      Math.round(deviceHeight * (metaWidth / deviceWidth)),
    );
    return clampLayoutViewport(metaWidth, scaledHeight);
  } catch {
    return { width: deviceWidth, height: deviceHeight };
  }
}

function queryDomSetViewport(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"setViewport"> {
  const deviceWidth =
    queryArgs && typeof queryArgs.width === "number"
      ? Math.max(1, Math.floor(queryArgs.width))
      : DEFAULT_VIEWPORT_WIDTH_PX;
  const deviceHeight =
    queryArgs && typeof queryArgs.height === "number"
      ? Math.max(1, Math.floor(queryArgs.height))
      : DEFAULT_VIEWPORT_HEIGHT_PX;
  const { width: viewportWidth, height: viewportHeight } = resolveLayoutViewport(
    pageState.dom,
    deviceWidth,
    deviceHeight,
    queryArgs?.mobile === true,
  );
  const dimsChanged =
    state.paintViewportW !== viewportWidth || state.paintViewportH !== viewportHeight;
  state.paintViewportW = viewportWidth;
  state.paintViewportH = viewportHeight;
  if (dimsChanged) {
    try {
      const internalState = getInternalState();
      internalState.mutationSeq = (internalState.mutationSeq | 0) + 1;
    } catch {}
  }
  try {
    const internalState = getInternalState();
    internalState.viewportW = viewportWidth;
    internalState.viewportH = viewportHeight;
  } catch {}
  try {
    pageState.dom.setViewport(viewportWidth, viewportHeight);
    setScrollOffset(state.scrollX, state.scrollY);
    return {
      ok: true,
      width: viewportWidth,
      height: viewportHeight,
      scrollX: state.scrollX,
      scrollY: state.scrollY,
    } satisfies QueryDomResult<"setViewport">;
  } catch (e) {
    return {
      ok: false,
      error: String((e && (e as Error).message) || e),
    } satisfies QueryDomResult<"setViewport">;
  }
}

function queryDomSetMediaType(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): QueryDomResult<"setMediaType"> {
  const mediaType = queryArgs && typeof queryArgs.media === "string" ? queryArgs.media : "";
  const normalised = mediaType === "print" ? "print" : "screen";
  const hasColorScheme = typeof queryArgs?.darkColorScheme === "boolean";
  const darkColorScheme = hasColorScheme ? (queryArgs.darkColorScheme as boolean) : undefined;
  const mediaChanged = state.currentMediaType !== normalised;
  const schemeChanged = hasColorScheme && state.darkColorScheme !== darkColorScheme;
  const changed = mediaChanged || schemeChanged;
  const quiet = !!(queryArgs && queryArgs.quiet);
  try {
    pageState.dom.setMediaType(mediaType);
    if (state.paintCacheHandle) {
      try {
        state.paintCacheHandle.setMediaType(mediaType);
      } catch {}
    }
    state.currentMediaType = normalised;
    if (darkColorScheme !== undefined) {
      try {
        setDarkColorScheme(darkColorScheme);
      } catch {}
      pageState.dom.setColorScheme(darkColorScheme);
      if (state.paintCacheHandle) {
        try {
          state.paintCacheHandle.setColorScheme(darkColorScheme);
        } catch {}
      }
      state.darkColorScheme = darkColorScheme;
    }
    if (changed && !quiet) {
      try {
        const internalState = getInternalState();
        internalState.mutationSeq = (internalState.mutationSeq | 0) + 1;
      } catch {}
    }
    return {
      ok: true,
      media: state.currentMediaType,
      changed,
    } satisfies QueryDomResult<"setMediaType">;
  } catch (e) {
    return {
      ok: false,
      error: String((e && (e as Error).message) || e),
    } satisfies QueryDomResult<"setMediaType">;
  }
}

function queryDomSetSuppressBackgrounds(
  queryArgs: Record<string, unknown>,
): QueryDomResult<"setSuppressBackgrounds"> {
  const enabled = !!(queryArgs && queryArgs.enabled);
  const SUPPRESS_BACKGROUND_STYLE_ID = "__ks_no_bg";
  try {
    const doc = state.document as any;
    if (!doc)
      return {
        ok: false,
        error: "no document",
      } satisfies QueryDomResult<"setSuppressBackgrounds">;
    const existing =
      typeof doc.getElementById === "function"
        ? doc.getElementById(SUPPRESS_BACKGROUND_STYLE_ID)
        : null;
    if (enabled) {
      if (existing)
        return {
          ok: true,
          changed: false,
        } satisfies QueryDomResult<"setSuppressBackgrounds">;
      const style = doc.createElement("style");
      style.id = SUPPRESS_BACKGROUND_STYLE_ID;
      style.textContent =
        "*,*::before,*::after{" +
        "background-color:transparent !important;" +
        "background-image:none !important;" +
        "}";
      const head = doc.head || doc.getElementsByTagName?.("head")?.[0];
      if (!head)
        return {
          ok: false,
          error: "no <head>",
        } satisfies QueryDomResult<"setSuppressBackgrounds">;
      head.appendChild(style);
      return { ok: true, changed: true } satisfies QueryDomResult<"setSuppressBackgrounds">;
    } else {
      if (!existing)
        return {
          ok: true,
          changed: false,
        } satisfies QueryDomResult<"setSuppressBackgrounds">;
      try {
        existing.parentNode?.removeChild(existing);
      } catch (e) {
        return {
          ok: false,
          error: String((e as any)?.message || e),
        } satisfies QueryDomResult<"setSuppressBackgrounds">;
      }
      return { ok: true, changed: true } satisfies QueryDomResult<"setSuppressBackgrounds">;
    }
  } catch (e) {
    return {
      ok: false,
      error: String((e as any)?.message || e),
    } satisfies QueryDomResult<"setSuppressBackgrounds">;
  }
}

// Deadlines must not use Date.now(): the clock can freeze while the isolate
// runs synchronously, so a drain loop bounded only by wall time never ends.
const MAX_IMAGE_DRAIN_ITERATIONS = 1000;

function drainClockNow(): number {
  return typeof performance !== "undefined" && performance.now ? performance.now() : Date.now();
}

async function queryDomAwaitPendingResources(
  pageState: QueryDomActiveState,
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"awaitPendingResources">> {
  const DEFAULT_PENDING_RESOURCE_TIMEOUT_MS = 15000;
  const timeoutMs =
    queryArgs && typeof queryArgs.timeoutMs === "number" && queryArgs.timeoutMs > 0
      ? queryArgs.timeoutMs
      : DEFAULT_PENDING_RESOURCE_TIMEOUT_MS;
  const drainStartedAt = drainClockNow();
  const deadline = drainStartedAt + timeoutMs;

  if (queryArgs && queryArgs.upgradeFonts === true) {
    try {
      upgradeToFullFonts();
    } catch {}
  }

  if (pageState.dom) demandFacesForScriptText(pageState.dom);
  const emoji = emojiPendingPromise();
  const cjk = cjkPendingPromise();
  const upgrade = upgradePendingPromise();
  const fontPromises: Promise<void>[] = [];
  if (emoji) fontPromises.push(emoji.catch(() => {}));
  if (cjk) fontPromises.push(cjk.catch(() => {}));
  for (const promise of scriptPendingPromises()) {
    fontPromises.push(promise.catch(() => {}));
  }
  for (const promise of symbolPendingPromises()) {
    fontPromises.push(promise.catch(() => {}));
  }
  if (upgrade) fontPromises.push(upgrade.catch(() => {}));
  let fontsTimedOut = false;
  const fontsDone =
    fontPromises.length === 0
      ? NativePromise.resolve()
      : NativePromise.race([
          NativePromise.all(fontPromises).then(() => {}),
          nativeSleep(timeoutMs).then(() => {
            fontsTimedOut = true;
          }),
        ]);

  if (fontPromises.length > 0) await fontsDone;
  const fontsMs = drainClockNow() - drainStartedAt;

  const scopeArg =
    queryArgs && typeof queryArgs.scope === "object"
      ? (queryArgs.scope as QueryDomArgs<"awaitPendingResources">["scope"])
      : null;
  const captureRect = (() => {
    if (!scopeArg) return null;
    if (scopeArg.mode === "viewport") {
      return {
        x: state.scrollX,
        y: state.scrollY,
        w: state.paintViewportW,
        h: state.paintViewportH,
      };
    }
    if (scopeArg.mode === "rect") {
      return {
        x: Number(scopeArg.x) || 0,
        y: Number(scopeArg.y) || 0,
        w: Number(scopeArg.w) || 0,
        h: Number(scopeArg.h) || 0,
      };
    }
    return null;
  })();

  // The drain below waits for these faces anyway; loading them before its first layout keeps
  // that layout from shaping the page in fallback fonts only to reshape it when they land.
  // Re-discover after a wave settles so fallback families fetch when a primary face fails or
  // lacks a glyph.
  const MAX_FONT_DISCOVERY_PASSES = 3;
  for (let pass = 0; pass < MAX_FONT_DISCOVERY_PASSES; pass++) {
    discoverFontFaces();
    if (fontsInflightCount() === 0) break;
    const remainingMs = Math.max(0, deadline - drainClockNow());
    if (remainingMs === 0) break;
    await NativePromise.race([fontsIdle(), nativeSleep(remainingMs)]);
  }
  const images = await drainPendingImages(pageState, captureRect, deadline, drainStartedAt);
  if (fontPromises.length > 0) {
    console.log(
      `[kitesurf-fonts] pre-render font drain settled in ` +
        `${fontsMs}ms (emoji=${!!emoji} cjk=${!!cjk} ` +
        `upgrade=${!!upgrade} timedOut=${fontsTimedOut})`,
    );
  }
  return {
    ok: true,
    waited: images.waited === true || fontPromises.length > 0,
    timedOut: images.timedOut === true || fontsTimedOut,
    fontsMs,
    fontsTimedOut,
    fonts: { emoji: !!emoji, cjk: !!cjk, upgrade: !!upgrade },
    images,
  } satisfies QueryDomResult<"awaitPendingResources">;
}

interface PendingImageCaptureRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface PendingImageDom {
  discoverPendingImages?: () => number;
  pendingImagesCount?: () => number;
  pendingImageNodes?: (url: string) => ArrayLike<number>;
  getBoundingClientRect?: (
    id: number,
  ) => { x?: number; y?: number; width?: number; height?: number } | null;
}

interface PendingImageScope {
  dom: PendingImageDom & { discoverPendingImages: () => number };
  captureRect: PendingImageCaptureRect | null;
  rectVerdicts: Map<string, boolean>;
  rectVerdictSeq: number;
}

function hasPendingImageDiscovery(
  dom: PendingImageDom | null,
): dom is PendingImageDom & { discoverPendingImages: () => number } {
  return dom !== null && typeof dom.discoverPendingImages === "function";
}

async function drainPendingImages(
  pageState: QueryDomActiveState,
  captureRect: PendingImageCaptureRect | null,
  deadline: number,
  drainStartedAt: number,
): Promise<PendingImageDrain> {
  const dom = pageState.dom as PendingImageDom | null;
  if (!hasPendingImageDiscovery(dom)) {
    return { waited: false, timedOut: false };
  }
  const scope: PendingImageScope = {
    dom,
    captureRect,
    rectVerdicts: new Map<string, boolean>(),
    rectVerdictSeq: -1,
  };
  try {
    ensurePaintDom();
  } catch {}
  const MIN_RESOLVE_GAP_MS = 250;
  const MAX_IMAGE_DRAIN_ITERATION_SAMPLES = 40;
  const IMAGE_DRAIN_POLL_INTERVAL_MS = 25;
  let waited = false;
  let pending = 0;
  let resolves = 0;
  let iterations = 0;
  let lastResolveSheetSeq = -1;
  let lastResolveAt = 0;
  const iterTimes: number[] = [];
  while (true) {
    iterations++;
    if (iterTimes.length < MAX_IMAGE_DRAIN_ITERATION_SAMPLES) {
      iterTimes.push(drainClockNow() - drainStartedAt);
    }
    const sheetSeq = getStylesheetDeliverySeq();
    const wantResolve =
      resolves === 0 ||
      (sheetSeq !== lastResolveSheetSeq && drainClockNow() - lastResolveAt >= MIN_RESOLVE_GAP_MS);
    if (wantResolve && (resolves === 0 || drainClockNow() < deadline)) {
      lastResolveSheetSeq = sheetSeq;
      lastResolveAt = drainClockNow();
      resolves++;
      try {
        pending = dom.discoverPendingImages() | 0;
      } catch {
        pending = 0;
      }
    } else {
      pending = readPendingImageCount(dom);
    }
    if (captureRect) {
      if (countRelevantInflightImages(scope) === 0) break;
    } else if (pending === 0 && !hasPaintRelevantInflight()) {
      break;
    }
    if (iterations > MAX_IMAGE_DRAIN_ITERATIONS || drainClockNow() >= deadline) {
      return reportPendingImageDrainTimeout({
        drainStartedAt,
        waited,
        pending,
        resolves,
        iterations,
        iterTimes,
      });
    }
    waited = true;
    await nativeSleep(IMAGE_DRAIN_POLL_INTERVAL_MS);
  }
  return {
    waited,
    timedOut: false,
    ms: drainClockNow() - drainStartedAt,
    pending: 0,
    inflight: 0,
    resolves,
    iterations,
    fetchStats: snapshotFetchStats(),
  };
}

function readPendingImageCount(dom: PendingImageDom): number {
  try {
    if (typeof dom.pendingImagesCount === "function") {
      return dom.pendingImagesCount() | 0;
    }
  } catch {}
  return 0;
}

function isPaintRelevantInflight(url: string): boolean {
  // Post-load async scripts/modules do not block paint; startup scripts started before load
  // still participate so DOMContentLoaded screenshots wait for initial rendering scripts.
  return !url.startsWith("postload-script:") && !url.startsWith("postload-module:");
}

function hasPaintRelevantInflight(): boolean {
  for (const url of resourceInflight) {
    if (isPaintRelevantInflight(url)) return true;
  }
  return false;
}

function countRelevantInflightImages(scope: PendingImageScope): number {
  let relevantCount = 0;
  for (const url of resourceInflight) {
    if (!isImageInflight(url) && isPaintRelevantInflight(url)) relevantCount++;
  }
  if (relevantCount > 0 || !scope.captureRect) return relevantCount;
  const seqNow = cascadeSeq() | 0;
  if (seqNow !== scope.rectVerdictSeq) {
    scope.rectVerdicts.clear();
    scope.rectVerdictSeq = seqNow;
  }
  for (const url of imageInflightUrls()) {
    const cached = scope.rectVerdicts.get(url);
    if (cached !== undefined) {
      if (cached) relevantCount++;
      continue;
    }
    const { known, hits } = imageUrlCaptureRelevance(scope.dom, url, scope.captureRect);
    const relevant = hits || !known;
    scope.rectVerdicts.set(url, relevant);
    if (relevant) relevantCount++;
  }
  return relevantCount;
}

function imageUrlCaptureRelevance(
  dom: PendingImageDom,
  url: string,
  captureRect: PendingImageCaptureRect,
): { known: boolean; hits: boolean } {
  let known = false;
  let hits = false;
  try {
    const ids = dom.pendingImageNodes ? Array.from(dom.pendingImageNodes(url)) : [];
    // If we know the waiting <img> nodes and none have a layout box intersecting captureRect
    // (e.g. display:none or detached), the image cannot paint in this capture. Keep known=false
    // only when ids is empty (CSS background-image, whose nodes are not listed here).
    if (ids.length > 0) known = true;
    for (const id of ids) {
      const range = dom.getBoundingClientRect ? dom.getBoundingClientRect(id) : null;
      if (!range) continue;
      const rectX = Number(range.x) || 0;
      const rectY = Number(range.y) || 0;
      const width = Number(range.width) || 0;
      const height = Number(range.height) || 0;
      if (
        rectX < captureRect.x + captureRect.w &&
        rectX + width > captureRect.x &&
        rectY < captureRect.y + captureRect.h &&
        rectY + height > captureRect.y
      ) {
        hits = true;
        break;
      }
    }
  } catch {
    invalidatePaintDom();
    known = false;
  }
  return { known, hits };
}

function reportPendingImageDrainTimeout(options: {
  drainStartedAt: number;
  waited: boolean;
  pending: number;
  resolves: number;
  iterations: number;
  iterTimes: number[];
}): PendingImageDrain {
  const currentTime = Date.now();
  const elapsedMs = Math.round(drainClockNow() - options.drainStartedAt);
  const stuck: string[] = [];
  const MAX_STUCK_RESOURCE_URLS_LOGGED = 4;
  for (const url of resourceInflight) {
    const started = inflightStartedAt.get(url);
    stuck.push(`${url}@${started ? currentTime - started : "?"}ms`);
    if (stuck.length >= MAX_STUCK_RESOURCE_URLS_LOGGED) break;
  }
  console.warn(
    `[ks-images] image drain timed out after ${elapsedMs}ms: ` +
      `pending=${options.pending} inflight=${resourceInflight.size} ` +
      `resolves=${options.resolves} iterations=${options.iterations}` +
      ` iterTimes=[${options.iterTimes.join(",")}]` +
      (stuck.length ? ` stuck: ${stuck.join(", ")}` : ""),
  );
  return {
    waited: options.waited,
    timedOut: true,
    ms: elapsedMs,
    pending: options.pending,
    inflight: resourceInflight.size,
    resolves: options.resolves,
    iterations: options.iterations,
    iterTimes: options.iterTimes,
    fetchStats: snapshotFetchStats(),
  };
}

type QueryDomLayoutSettingsMethod = Extract<
  QueryDomMethod,
  "pageBoxJson" | "setLayoutMode" | "getLayoutMode" | "setCdpDomActive"
>;

function queryDomLayoutSettings(
  pageState: QueryDomActiveState,
  method: QueryDomLayoutSettingsMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomLayoutSettingsMethod> {
  switch (method) {
    case "pageBoxJson": {
      try {
        const json = pageState.dom.pageBoxJson();
        return { ok: true, json } satisfies QueryDomResult<"pageBoxJson">;
      } catch (e) {
        return {
          ok: false,
          error: String((e && (e as Error).message) || e),
        } satisfies QueryDomResult<"pageBoxJson">;
      }
    }
    case "setLayoutMode": {
      const mode = queryArgs && typeof queryArgs.mode === "string" ? queryArgs.mode : "full";
      try {
        if (typeof pageState.dom.setLayoutMode === "function") {
          pageState.dom.setLayoutMode(mode);
          return {
            ok: true,
            mode: pageState.dom.layoutMode ? pageState.dom.layoutMode() : mode,
          } satisfies QueryDomResult<"setLayoutMode">;
        }
        return {
          ok: false,
          error: "setLayoutMode unsupported in this wasm build",
        } satisfies QueryDomResult<"setLayoutMode">;
      } catch (e) {
        return {
          ok: false,
          error: String((e && (e as Error).message) || e),
        } satisfies QueryDomResult<"setLayoutMode">;
      }
    }
    case "getLayoutMode": {
      try {
        return {
          mode: pageState.dom.layoutMode ? pageState.dom.layoutMode() : "full",
        } satisfies QueryDomResult<"getLayoutMode">;
      } catch {
        return { mode: "full" } satisfies QueryDomResult<"getLayoutMode">;
      }
    }
    case "setCdpDomActive": {
      try {
        ksInternals.cdpDomActive = !!(queryArgs && queryArgs.active);
      } catch {}
      return { ok: true } satisfies QueryDomResult<"setCdpDomActive">;
    }
  }
}

type QueryDomNodeHandleMethod = Extract<
  QueryDomMethod,
  "describeNode" | "resolveNode" | "getAttributes" | "focus"
>;

function queryDomNodeHandle(
  pageState: QueryDomActiveState,
  method: QueryDomNodeHandleMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomNodeHandleMethod> {
  switch (method) {
    case "describeNode": {
      const id = numericNodeId(queryArgs);
      if (id == null) {
        return {
          node: {
            nodeId: 0,
            backendNodeId: 0,
            nodeType: 1,
            nodeName: "",
            localName: "",
            nodeValue: "",
          },
        } satisfies QueryDomResult<"describeNode">;
      }
      try {
        const budgetError = pageState.dom.nodeDescriptionBudgetError(id);
        if (budgetError) return { budgetError } satisfies QueryDomResult<"describeNode">;
        const info = pageState.dom.nodeInfo(id);
        if (info) {
          delete info.attributeNamespaces;
          return { node: { ...info, backendNodeId: id } } satisfies QueryDomResult<"describeNode">;
        }
      } catch {}
      return {
        node: {
          nodeId: 0,
          backendNodeId: 0,
          nodeType: 1,
          nodeName: "",
          localName: "",
          nodeValue: "",
        },
      } satisfies QueryDomResult<"describeNode">;
    }
    case "resolveNode": {
      const id = numericNodeId(queryArgs);
      if (id == null) return {} satisfies QueryDomResult<"resolveNode">;
      const element = state.resolveNodeId(id);
      if (!element) return {} satisfies QueryDomResult<"resolveNode">;
      const objectId = mintHandle(element);
      return {
        object: {
          type: "object",
          subtype: "node",
          className: "Element",
          description: "Element",
          objectId,
        },
      } satisfies QueryDomResult<"resolveNode">;
    }
    case "getAttributes": {
      const id = numericNodeId(queryArgs);
      if (id == null) return { attributes: [] } satisfies QueryDomResult<"getAttributes">;
      try {
        const info: unknown = pageState.dom.nodeInfo(id);
        const attributes = isObjectRecord(info) ? info.attributes : undefined;
        return {
          attributes: isStringArray(attributes) ? attributes : [],
        } satisfies QueryDomResult<"getAttributes">;
      } catch {
        return { attributes: [] } satisfies QueryDomResult<"getAttributes">;
      }
    }
    case "focus": {
      const id = numericNodeId(queryArgs);
      if (id == null) return {} satisfies QueryDomResult<"focus">;
      const element = state.resolveNodeId(id);
      if (!element || typeof element.focus !== "function")
        return {} satisfies QueryDomResult<"focus">;
      try {
        element.focus();
      } catch {}
      return {} satisfies QueryDomResult<"focus">;
    }
  }
}

// Chrome's center-if-needed: a rect wholly shown by the viewport and by every clipping ancestor
// stays put, any other is centred. Puppeteer's locator scrolls this way and re-checks per click.
function queryDomScrollIntoView(
  queryArgs: Record<string, unknown>,
): QueryDomResult<"scrollIntoViewIfNeeded"> {
  const id = numericNodeId(queryArgs);
  const node = id == null ? null : state.resolveNodeId(id);
  const element =
    node && typeof node.getBoundingClientRect === "function" ? node : (node?.parentElement ?? null);
  const box = element?.getBoundingClientRect?.() ?? null;
  if (!element || !box || typeof element.scrollIntoView !== "function") return { found: false };
  const sub = rectArg(queryArgs.rect);
  const r = sub
    ? { left: box.left + sub.x, top: box.top + sub.y, width: sub.width, height: sub.height }
    : box;
  const vw = Number(ksGlobal.innerWidth) || 0;
  const vh = Number(ksGlobal.innerHeight) || 0;
  const inViewport = r.left >= 0 && r.top >= 0 && r.left + r.width <= vw && r.top + r.height <= vh;
  if (inViewport && !clippedByAncestor(element._id, r)) return { found: true, scrolled: false };
  element.scrollIntoView({ block: "center", inline: "center" });
  return { found: true, scrolled: true };
}

interface ViewportRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

// The overflow boxes Element.scrollIntoView scrolls, below the root: a rect outside one's client
// area is hidden though the window would show it, like a button in a scrolled consent dialog.
function clippedByAncestor(elementId: number | undefined, r: ViewportRect): boolean {
  const dom = state.dom;
  const paint = ensurePaintDom();
  if (typeof elementId !== "number" || !dom || !paint) return false;
  let cur = elementId;
  try {
    const rootId = dom.querySelector("html");
    for (let hops = 0; hops < MAX_ANCESTOR_STYLE_HOPS; hops++) {
      const parent = dom.parentId(cur);
      if (typeof parent !== "number" || parent < 0 || parent === rootId) return false;
      if (clipsRect(paint, parent, r)) return true;
      cur = parent;
    }
  } catch {
    invalidatePaintDom();
  }
  return false;
}

function clipsRect(paint: DomHandle, id: number, r: ViewportRect): boolean {
  const info: unknown = paint.nodeScrollInfo(id);
  const box = rectWithScrollOffset(paint.getBoundingClientRect(id));
  if (typeof info !== "object" || info === null || !box) return false;
  const num = (key: string): number => Number(Reflect.get(info, key)) || 0;
  const left = box.x + num("clientLeft");
  const top = box.y + num("clientTop");
  const outX = r.left < left || r.left + r.width > left + num("clientWidth");
  const outY = r.top < top || r.top + r.height > top + num("clientHeight");
  return (!!Reflect.get(info, "overflowsX") && outX) || (!!Reflect.get(info, "overflowsY") && outY);
}

// CDP's optional DOM.Rect, relative to the node's border box; anything else reads as absent.
function rectArg(v: unknown): { x: number; y: number; width: number; height: number } | null {
  if (typeof v !== "object" || v === null) return null;
  const num = (key: string): number | null => {
    const n: unknown = Reflect.get(v, key);
    return typeof n === "number" && Number.isFinite(n) ? n : null;
  };
  const x = num("x");
  const y = num("y");
  const width = num("width");
  const height = num("height");
  return x !== null && y !== null && width !== null && height !== null
    ? { x, y, width, height }
    : null;
}

function queryDomPageState(): QueryDomResult<"getPageState"> {
  let href = "";
  let title = "";
  try {
    href = String(ksGlobal.location?.href ?? "");
  } catch {}
  try {
    title = String(ksGlobal.document?.title ?? "");
  } catch {}
  return {
    seq: getInternalState().mutationSeq | 0,
    scrollX: state.scrollX,
    scrollY: state.scrollY,
    href,
    title,
  } satisfies QueryDomResult<"getPageState">;
}

type QueryDomFormStateMethod = Extract<
  QueryDomMethod,
  "formStateSnapshot" | "setControlValueAsUser"
>;

function queryDomFormState(
  pageState: QueryDomActiveState,
  method: QueryDomFormStateMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomFormStateMethod> {
  switch (method) {
    case "formStateSnapshot": {
      // A partial snapshot is incomplete if any control could not be resolved or read.
      const before = getInternalState().mutationSeq | 0;
      let complete = true;
      const values: Array<[number, string]> = [];
      const checked: Array<[number, boolean]> = [];
      const selected: Array<[number, boolean]> = [];
      let ids: number[] = [];
      try {
        ids = Array.from(pageState.dom.querySelectorAll("input,textarea,select")).filter(
          (n): n is number => typeof n === "number" && n >= 0,
        );
      } catch {
        complete = false;
      }
      for (const id of ids)
        complete = collectFormControlState(id, values, checked, selected) && complete;
      return {
        values,
        checked,
        selected,
        ...(queryArgs.includeReadStamp === true
          ? {
              readStamp: {
                before,
                after: getInternalState().mutationSeq | 0,
                complete,
              },
            }
          : {}),
      } satisfies QueryDomResult<"formStateSnapshot">;
    }
    case "setControlValueAsUser": {
      const id = numericNodeId(queryArgs);
      if (id == null)
        return {
          changed: false,
          error: "bad nodeId",
        } satisfies QueryDomResult<"setControlValueAsUser">;
      const element = state.resolveNodeId(id);
      if (!element)
        return {
          changed: false,
          error: "no such node",
        } satisfies QueryDomResult<"setControlValueAsUser">;
      const result = setControlValueAsUser(element, Reflect.get(Object(queryArgs), "value"));
      let value = "";
      try {
        value = String(element.value ?? "");
      } catch {}
      return { ...result, value } satisfies QueryDomResult<"setControlValueAsUser">;
    }
  }
}

type QueryDomPaintDamageMethod = Extract<QueryDomMethod, "markPaintDamage" | "paintDamageSince">;

function queryDomPaintDamage(
  method: QueryDomPaintDamageMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomPaintDamageMethod> {
  // Accessibility text can miss restyles such as class-only selection;
  // paint damage records that change.
  const paint = ensurePaintDom();
  if (!paint) return {};
  try {
    if (method === "markPaintDamage") {
      paint.paintDamageMark?.();
      return {};
    }
    const raw = String(paint.paintDamageSince?.(numericNodeId(queryArgs) ?? 0) ?? "");
    return raw ? JSON.parse(raw) : {};
  } catch {
    invalidatePaintDom();
    return {};
  }
}

function queryDomMemoryStats(queryArgs: Record<string, unknown>): QueryDomResult<"getMemoryStats"> {
  if (queryArgs.resetPeak === true) ks_swap_alloc_reset_peak_window();
  const bytes = getCoreWasmMemoryBytes();
  const initialBytes = getCoreWasmMemoryInitialBytes();
  let bridge = null;
  try {
    bridge = {
      ...JSON.parse(ks_bridge_pins()),
      ...JSON.parse(ks_cycle_stats()),
      boaCode: JSON.parse(ks_code_stats()),
      swapAlloc: JSON.parse(ks_swap_alloc_stats()),
    };
  } catch {
    bridge = null;
  }
  let domFastpath = null;
  try {
    domFastpath = JSON.parse(state.dom?.fastpathStats?.() ?? "null");
  } catch {
    domFastpath = null;
  }
  let domNodes: number | null = null;
  try {
    domNodes = state.dom?.nodeCount?.() ?? null;
  } catch {
    domNodes = null;
  }
  return {
    bytes,
    initialBytes,
    deltaBytes: Math.max(0, bytes - initialBytes),
    bridge,
    domFastpath,
    domNodes,
    wrappers: detachedWrapperStats(),
    paint: paintPrepStats(),
    layout: layoutResolveStats(),
    intersectionObserver: intersectionObserverStats(),
    timerWheel: { ...timerWheelStats(), shim: deferShimStats() },
  } satisfies QueryDomResult<"getMemoryStats">;
}

type QueryDomDiagnosticsMethod = Extract<
  QueryDomMethod,
  "boaForceCollect" | "getFontFaces" | "getMemprofDump" | "resetMemprof"
>;

function queryDomDiagnostics(
  method: QueryDomDiagnosticsMethod,
): QueryDomResult<QueryDomDiagnosticsMethod> {
  switch (method) {
    case "boaForceCollect": {
      try {
        const collected = JSON.parse(ks_boa_force_collect());
        ks_cycle_collect(false);
        return collected satisfies QueryDomResult<"boaForceCollect">;
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : String(err),
        } satisfies QueryDomResult<"boaForceCollect">;
      }
    }
    case "getFontFaces": {
      try {
        return { json: font_families_json() } satisfies QueryDomResult<"getFontFaces">;
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : String(err),
        } satisfies QueryDomResult<"getFontFaces">;
      }
    }
    case "getMemprofDump": {
      const dump = ksInternals.memprofDump;
      if (typeof dump !== "function") {
        return {
          error: "memprof recorder not installed (build with KITESURF_MEMPROF=1)",
        } satisfies QueryDomResult<"getMemprofDump">;
      }
      try {
        return { json: dump() } satisfies QueryDomResult<"getMemprofDump">;
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : String(err),
        } satisfies QueryDomResult<"getMemprofDump">;
      }
    }
    case "resetMemprof": {
      const reset = ksInternals.memprofReset;
      if (typeof reset !== "function") {
        return {
          error: "memprof recorder not installed (build with KITESURF_MEMPROF=1)",
        } satisfies QueryDomResult<"resetMemprof">;
      }
      try {
        reset();
        return { ok: true } satisfies QueryDomResult<"resetMemprof">;
      } catch (err) {
        return {
          error: err instanceof Error ? err.message : String(err),
        } satisfies QueryDomResult<"resetMemprof">;
      }
    }
  }
}

type QueryDomWebMcpReadMethod = Extract<
  QueryDomMethod,
  "webmcpGetTools" | "webmcpStopWatchingTools" | "webmcpCancelTool"
>;

function queryDomWebMcpRead(
  method: QueryDomWebMcpReadMethod,
  queryArgs: Record<string, unknown>,
): QueryDomResult<QueryDomWebMcpReadMethod> {
  switch (method) {
    case "webmcpGetTools": {
      try {
        return {
          tools: listModelContextTools(queryArgs.watchRevision),
        } satisfies QueryDomResult<"webmcpGetTools">;
      } catch (err) {
        return {
          tools: [],
          error: err instanceof Error ? err.message : String(err),
        } satisfies QueryDomResult<"webmcpGetTools">;
      }
    }
    case "webmcpStopWatchingTools": {
      stopModelContextToolWatch(queryArgs.watchRevision);
      return {} satisfies QueryDomResult<"webmcpStopWatchingTools">;
    }
    case "webmcpCancelTool": {
      return {
        aborted: cancelModelContextTool(queryArgs.invocationId),
      } satisfies QueryDomResult<"webmcpCancelTool">;
    }
  }
}

async function queryDomWebMcpCall(
  queryArgs: Record<string, unknown>,
): Promise<QueryDomResult<"webmcpCallTool">> {
  const result = await callModelContextTool(
    String(queryArgs.name ?? ""),
    queryArgs.args,
    queryArgs.invocationId,
  );
  await yieldToDuePageTasks(3);
  return result satisfies QueryDomResult<"webmcpCallTool">;
}

// V8 substrings of 13+ chars point into their parent, so a long doctype ID would keep the whole
// page source reachable for the life of the page. join() builds a fresh string.
function unsharedString(value: string): string {
  return [...value].join("");
}

function numericNodeId(params: Record<string, unknown>): number | null {
  if (typeof params.nodeId === "number") return params.nodeId;
  if (typeof params.backendNodeId === "number") return params.backendNodeId;
  if (typeof params.objectId === "string") {
    if (params.objectId.startsWith("node:")) {
      const nodeId = Number(params.objectId.slice(5));
      return Number.isFinite(nodeId) ? nodeId : null;
    }
    if (params.objectId.startsWith("ps:")) {
      const nodeObject: unknown = lookupHandle(params.objectId);
      if (
        nodeObject !== null &&
        (typeof nodeObject === "object" || typeof nodeObject === "function")
      ) {
        const nodeId: unknown = Reflect.get(nodeObject, "_id");
        if (typeof nodeId === "number") return nodeId;
      }
    }
  }
  return null;
}

export default {
  fetch(): Response {
    return new Response("PageScript", { status: 404 });
  },
};
