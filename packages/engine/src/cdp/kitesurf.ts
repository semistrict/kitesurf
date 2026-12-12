// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Handles Kitesurf CDP methods for scene transfer, engine settings, and diagnostics.

import type { Protocol } from "devtools-protocol";
import type { ProtocolMapping } from "devtools-protocol/types/protocol-mapping";
import type { DispatchCtx } from "./dispatch.ts";
import type { CdpMethod, CdpRequest, CdpResultOf, TargetState } from "./types.ts";
import { CdpMethodNotFound, defineDomain, type CdpDomainMethods } from "./domain.ts";
import type { QueryDomResult } from "@kitesurf/jsrpc-types/query-dom";
import {
  sessionOf,
  stubQueryDom,
  type QueryDomCarrier,
  type QueryDomMethod,
} from "./page-session.ts";
import { engineMemoryBreakdown, storageForContextId } from "./target.ts";
import { changeLocalStorage } from "./storage-copies.ts";
import { setCdpCookie } from "../cookies.ts";
import { parseStorageState, storageStateOps } from "../state/storage-state.ts";

function firstPageTarget(ctx: DispatchCtx): TargetState | null {
  for (const t of ctx.browser.targets.values()) {
    if (t.type === "page") return t;
  }
  return null;
}

function coerceMode(raw: unknown): Protocol.Kitesurf.LayoutMode {
  if (typeof raw !== "string") return "full";
  const lower = raw.toLowerCase();
  if (lower === "off" || lower === "0" || lower === "false") return "off";
  return "full";
}

function targetIdOf(params: { targetId?: unknown } | undefined): string | null {
  return typeof params?.targetId === "string" ? params.targetId : null;
}

// Target-scoped page methods default to the first page, as the other Kitesurf methods do.
function pageTargetFor(
  ctx: DispatchCtx,
  params: { targetId?: unknown } | undefined,
): TargetState | null {
  const targetId = targetIdOf(params);
  const target =
    targetId === null ? firstPageTarget(ctx) : (ctx.browser.targets.get(targetId) ?? null);
  return target?.type === "page" ? target : null;
}

function noPageScript(target: TargetState | null): string {
  return target ? "no PageScript" : "target not found";
}

// paintDamageSince always takes a node to leave out; this external id is never minted.
const NO_EXCLUDED_NODE = 0xffff_ffff;

// setStorageState changes this many origins at once, so a file of many origins does not hold
// every origin's area and every push to its open copies in memory together.
const STORAGE_STATE_ORIGIN_BATCH = 32;

function positiveNodeId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : null;
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

const OUTBOUND_FILTER_FIELDS = [
  "allowRequestPattern",
  "rejectRequestPattern",
  "allowResourceTypes",
  "rejectResourceTypes",
] as const;

function cdpResult<M extends CdpMethod>(
  _req: { method: M },
  result: CdpResultOf<M>,
): CdpResultOf<M> {
  return result;
}

const PAGE_DIAGNOSTIC_OPS = {
  "Kitesurf.getFontFaces": "getFontFaces",
  "Kitesurf.getMemprofDump": "getMemprofDump",
  "Kitesurf.resetMemprof": "resetMemprof",
  "Kitesurf.boaForceCollect": "boaForceCollect",
} as const satisfies Partial<Record<CdpRequest["method"], QueryDomMethod>>;

const kitesurfMethods = {
  "Kitesurf.getSessionInfo": (ctx, req) => {
    const meta = ctx.analytics.meta;
    return cdpResult(req, {
      sessionId: meta.sessionId,
      entrypoint: meta.entrypoint,
      connectionMode: meta.connectionMode,
      environment: meta.environment,
      buildVersion: meta.buildVersion,
      colo: meta.colo,
    });
  },

  "Kitesurf.setLayoutMode": async (ctx, req) => {
    const mode = coerceMode(req.params?.mode);
    const targetId = targetIdOf(req.params);

    if (targetId === null) {
      ctx.browser.layoutMode = mode;
      const updated: string[] = [];
      for (const t of ctx.browser.targets.values()) {
        t.layoutMode = mode;
        if (t.type === "page") {
          await sessionOf(ctx, t).callIfLive.setLayoutMode({ mode });
        }
        updated.push(t.targetId);
      }
      return cdpResult(req, { mode, scope: "browser", targets: updated });
    }

    const target = ctx.browser.targets.get(targetId);
    if (!target) {
      return cdpResult(req, {
        mode,
        scope: "target",
        targetId,
        error: "target not found",
      });
    }
    target.layoutMode = mode;
    if (target.type === "page" && target.pageScript) {
      try {
        await stubQueryDom(target.pageScript, "setLayoutMode", { mode });
      } catch (err) {
        return cdpResult(req, {
          mode,
          scope: "target",
          targetId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return cdpResult(req, { mode, scope: "target", targetId });
  },

  "Kitesurf.getLayoutMode": async (ctx, req) => {
    const targetId = targetIdOf(req.params);
    if (targetId === null) {
      return cdpResult(req, { mode: ctx.browser.layoutMode });
    }
    const target = ctx.browser.targets.get(targetId);
    if (!target) {
      return cdpResult(req, {
        mode: ctx.browser.layoutMode,
        error: "target not found",
      });
    }
    if (target.type === "page") {
      const reply = await sessionOf(ctx, target).callIfLive.getLayoutMode({});
      if (reply && typeof reply.mode === "string") {
        return cdpResult(req, { mode: reply.mode });
      }
    }
    return cdpResult(req, { mode: target.layoutMode });
  },

  "Kitesurf.getRendererInfo": (ctx, req) => {
    return cdpResult(req, {
      enabled: false,
      active: false,
      framesRendered: 0,
      partialFramesRendered: 0,
      relaunchCount: 0,
      rendererWasmBytes: null,
      rendererWasmDeltaBytes: null,
      initialRes: null,
      partialRaster: !ctx.browser.skipPartialRaster,
    });
  },

  "Kitesurf.setPartialRaster": (ctx, req) => {
    const enabled = req.params?.enabled !== false;
    ctx.browser.skipPartialRaster = !enabled;
    return cdpResult(req, { enabled });
  },

  "Kitesurf.disposeRenderer": (_ctx, req) => {
    return cdpResult(req, { disposed: false });
  },

  "Kitesurf.getNavigatePhases": (ctx, req) => {
    const targetId = targetIdOf(req.params);
    if (targetId === null) {
      const byTarget: Record<string, Protocol.Kitesurf.NavigatePhases | null> = {};
      for (const t of ctx.browser.targets.values()) {
        if (t.type !== "page") continue;
        byTarget[t.targetId] = t.lastNavigatePhases;
      }
      return cdpResult(req, { byTarget });
    }
    const target = ctx.browser.targets.get(targetId);
    if (!target) {
      return cdpResult(req, { phases: null, error: "target not found" });
    }
    return cdpResult(req, { phases: target.lastNavigatePhases });
  },

  "Kitesurf.hasPendingCriticalResources": async (ctx, req) => {
    const targetId = targetIdOf(req.params);
    const ask = async (
      t: TargetState,
    ): Promise<Protocol.Kitesurf.PendingCriticalResources | null> => {
      if (t.type !== "page") return null;
      if (!t.pageScript) return { pending: false, error: "no PageScript" };
      try {
        const reply = await stubQueryDom(t.pageScript, "hasPendingCriticalResources", {});
        return { pending: !!reply?.pending, error: reply?.error };
      } catch (err) {
        return {
          pending: false,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
    if (targetId === null) {
      const byTarget: Record<string, Protocol.Kitesurf.PendingCriticalResources | null> = {};
      for (const t of ctx.browser.targets.values()) {
        if (t.type !== "page") continue;
        byTarget[t.targetId] = await ask(t);
      }
      return cdpResult(req, { byTarget });
    }
    const target = ctx.browser.targets.get(targetId);
    if (!target) {
      return cdpResult(req, { pending: false, error: "target not found" });
    }
    return cdpResult(req, (await ask(target)) ?? {});
  },

  "Kitesurf.getPageState": async (ctx, req) => {
    const target = pageTargetFor(ctx, req.params);
    if (!target?.pageScript) return cdpResult(req, { error: noPageScript(target) });
    try {
      const reply = await stubQueryDom(target.pageScript, "getPageState", {});
      return cdpResult(req, reply ?? {});
    } catch (err) {
      return cdpResult(req, { error: errorText(err) });
    }
  },

  "Kitesurf.setControlValue": async (ctx, req) => {
    const nodeId = positiveNodeId(req.params?.nodeId);
    if (nodeId === null) return cdpResult(req, { changed: false, error: "bad nodeId" });
    const target = pageTargetFor(ctx, req.params);
    if (!target?.pageScript) {
      return cdpResult(req, { changed: false, error: noPageScript(target) });
    }
    try {
      const reply = await stubQueryDom(target.pageScript, "setControlValueAsUser", {
        nodeId,
        value: req.params?.value,
      });
      return cdpResult(req, {
        changed: reply?.changed === true,
        value: reply?.value,
        error: reply?.error,
      });
    } catch (err) {
      return cdpResult(req, { changed: false, error: errorText(err) });
    }
  },

  "Kitesurf.markPaintDamage": async (ctx, req) => {
    const target = pageTargetFor(ctx, req.params);
    if (!target?.pageScript) return cdpResult(req, { error: noPageScript(target) });
    try {
      await stubQueryDom(target.pageScript, "markPaintDamage", {});
      return cdpResult(req, {});
    } catch (err) {
      return cdpResult(req, { error: errorText(err) });
    }
  },

  "Kitesurf.getPaintDamageSince": async (ctx, req) => {
    const raw = req.params?.excludeNodeId;
    const nodeId = raw === undefined ? NO_EXCLUDED_NODE : positiveNodeId(raw);
    if (nodeId === null) {
      return cdpResult(req, { nodeIds: [], overflow: false, error: "bad nodeId" });
    }
    const target = pageTargetFor(ctx, req.params);
    if (!target?.pageScript) {
      return cdpResult(req, { nodeIds: [], overflow: false, error: noPageScript(target) });
    }
    try {
      const reply = await stubQueryDom(target.pageScript, "paintDamageSince", { nodeId });
      return cdpResult(req, {
        nodeIds: Array.isArray(reply?.ids) ? reply.ids : [],
        overflow: reply?.overflow === true,
      });
    } catch (err) {
      return cdpResult(req, { nodeIds: [], overflow: false, error: errorText(err) });
    }
  },

  "Kitesurf.getMemoryStats": async (ctx, req) => {
    const targetId = targetIdOf(req.params);
    const resetPeak = req.params?.resetPeak === true;
    const askStub = async (stub: QueryDomCarrier) => {
      try {
        const reply = await stubQueryDom(stub, "getMemoryStats", { resetPeak });
        return {
          wasmBytes: typeof reply?.bytes === "number" ? reply.bytes : 0,
          wasmInitialBytes: typeof reply?.initialBytes === "number" ? reply.initialBytes : 0,
          wasmDeltaBytes: typeof reply?.deltaBytes === "number" ? reply.deltaBytes : 0,
          bridge: reply?.bridge ?? null,
          domFastpath: reply?.domFastpath ?? null,
          domNodes: typeof reply?.domNodes === "number" ? reply.domNodes : null,
          wrappers: reply?.wrappers ?? null,
          paint: reply?.paint ?? null,
          layout: reply?.layout ?? null,
          intersectionObserver: reply?.intersectionObserver ?? null,
          timerWheel: reply?.timerWheel ?? null,
          error: reply?.error,
        };
      } catch (err) {
        return {
          wasmBytes: 0,
          wasmInitialBytes: 0,
          wasmDeltaBytes: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    };
    const ask = async (t: TargetState) => {
      if (t.type !== "page") return null;
      if (!t.pageScript) {
        return {
          wasmBytes: 0,
          wasmInitialBytes: 0,
          wasmDeltaBytes: 0,
          frameWasmBytes: 0,
          frameWasmDeltaBytes: 0,
          error: "no PageScript",
        };
      }
      const children = [...t.frames.values()]
        .map((f) => f.pageScript)
        .filter((s): s is NonNullable<typeof s> => Boolean(s));
      const [own, ...replies] = await Promise.all([
        askStub(t.pageScript),
        ...children.map((s) => askStub(s)),
      ]);
      let frameWasmBytes = 0;
      let frameWasmDeltaBytes = 0;
      for (const child of replies) {
        frameWasmBytes += child.wasmBytes;
        frameWasmDeltaBytes += child.wasmDeltaBytes;
      }
      return { ...own, frameWasmBytes, frameWasmDeltaBytes };
    };
    if (targetId === null) {
      const byTarget: Record<string, Protocol.Kitesurf.MemoryStats | null> = {};
      let pageScriptBytes = 0;
      let pageScriptDeltaBytes = 0;
      for (const t of ctx.browser.targets.values()) {
        if (t.type !== "page") continue;
        const stats = await ask(t);
        byTarget[t.targetId] = stats;
        if (!stats) continue;
        pageScriptBytes += stats.wasmBytes + stats.frameWasmBytes;
        pageScriptDeltaBytes += stats.wasmDeltaBytes + stats.frameWasmDeltaBytes;
      }
      const engine = engineMemoryBreakdown(ctx.browser);
      const renderer = {
        wasmBytes: 0,
        wasmInitialBytes: 0,
        wasmDeltaBytes: 0,
      };
      return cdpResult(req, {
        byTarget,
        engine,
        renderer,
        isolatesKilled: ctx.browser.workerBudget.isolatesKilled,
        total: {
          bytes: engine.accountedBytes + pageScriptBytes + renderer.wasmBytes,
          deltaBytes: engine.wasmDeltaBytes + pageScriptDeltaBytes + renderer.wasmDeltaBytes,
          engineBytes: engine.accountedBytes,
          pageScriptBytes,
          rendererBytes: renderer.wasmBytes,
        },
      });
    }
    const target = ctx.browser.targets.get(targetId);
    if (!target) {
      return cdpResult(req, { wasmBytes: 0, error: "target not found" });
    }
    return cdpResult(req, (await ask(target)) ?? {});
  },

  // Replace a browser context's cookies and localStorage with a playwright storageState, as
  // newContext({ storageState }) starts one; a bad file or context id changes nothing. A cookie the
  // jar's Set-Cookie checks refuse is dropped. Open documents get the localStorage at once, with
  // no `storage` event; cookies reach the next request, and document.cookie the next document.
  "Kitesurf.setStorageState": async (ctx, req) => {
    const browserContextId: unknown = req.params?.browserContextId;
    if (browserContextId !== undefined && typeof browserContextId !== "string") {
      throw new Error("browserContextId: not a string");
    }
    const { jar, localStorage } = storageForContextId(ctx, browserContextId);
    const state = parseStorageState(req.params?.storageState);
    jar.clear();
    for (const cookie of state.cookies) setCdpCookie(jar, cookie);
    const ops = Array.from(storageStateOps(state, localStorage.origins()));
    for (let i = 0; i < ops.length; i += STORAGE_STATE_ORIGIN_BATCH) {
      await Promise.all(
        ops
          .slice(i, i + STORAGE_STATE_ORIGIN_BATCH)
          .map(([origin, list]) =>
            changeLocalStorage(ctx, localStorage, origin, list, { url: null }),
          ),
      );
    }
    return {};
  },

  "Kitesurf.setOutboundFilters": async (ctx, req) => {
    const { compileOutboundFilters, registerOutboundFilters } =
      await import("./outbound-filter-registry.ts");
    const params = req.params ?? {};
    const input: Partial<Record<(typeof OUTBOUND_FILTER_FIELDS)[number], string[]>> = {};
    for (const name of OUTBOUND_FILTER_FIELDS) {
      const value: unknown = params[name];
      if (!Array.isArray(value)) continue;
      const strings = value.filter((s): s is string => typeof s === "string");
      if (strings.length !== value.length) {
        return cdpResult(req, { ok: false, error: `${name} must be an array of strings` });
      }
      input[name] = strings;
    }
    const compiled = compileOutboundFilters(input);
    if (!compiled.ok) {
      return cdpResult(req, { ok: false, error: compiled.error });
    }
    registerOutboundFilters(ctx.connectionId, compiled.filters);
    return cdpResult(req, { ok: true });
  },

  "Kitesurf.getScreencastStatus": (ctx, req) => {
    const targetId = targetIdOf(req.params);
    const target = targetId ? ctx.browser.targets.get(targetId) : firstPageTarget(ctx);
    if (!target) {
      return cdpResult(req, { error: "no page target" });
    }
    const sc = ctx.browser.screencasts.get(target.targetId);
    const where = {
      targetId: target.targetId,
      targetUrl: target.url,
      hasPageScript: target.pageScript !== null,
      generation: target.navigateGeneration,
      pageTargets: [...ctx.browser.targets.values()].filter((t) => t.type === "page").length,
    };
    if (!sc) {
      return cdpResult(req, { active: false, ...where });
    }
    return cdpResult(req, {
      active: !sc.stopped,
      framesDropped: sc.framesDropped,
      lastError: sc.lastRenderError ?? "",
      inFlight: sc.frameSeq - sc.lastAckedSeq,
      ...where,
    });
  },

  "Kitesurf.getConnectionInfo": (ctx, req) => {
    return cdpResult(req, { connectionId: ctx.connectionId });
  },

  "Kitesurf.getFontFaces": (ctx, req) => pageDiagnostic(ctx, req.params, "getFontFaces"),
  "Kitesurf.getMemprofDump": (ctx, req) => pageDiagnostic(ctx, req.params, "getMemprofDump"),
  "Kitesurf.resetMemprof": (ctx, req) => pageDiagnostic(ctx, req.params, "resetMemprof"),
  "Kitesurf.boaForceCollect": (ctx, req) => pageDiagnostic(ctx, req.params, "boaForceCollect"),
} satisfies Required<Pick<CdpDomainMethods<"Kitesurf">, keyof ProtocolMapping.KitesurfCommands>>;

// Every Kitesurf method protocol-extensions.ts declares has a handler. The host extension answers
// the commands this map does not know, so public handlers win; any other command is not found.
export const kitesurfDomain = defineDomain("Kitesurf", {
  methods: kitesurfMethods,
  fallback: async (ctx, req) => {
    const extended = ctx.commandExtension ? await ctx.commandExtension(ctx, req) : null;
    if (!extended?.handled) throw new CdpMethodNotFound(req.method);
    return extended.result;
  },
});

type PageDiagnosticOp = (typeof PAGE_DIAGNOSTIC_OPS)[keyof typeof PAGE_DIAGNOSTIC_OPS];

// Each method passes its own op, so its reply is checked against that method's declared result.
async function pageDiagnostic<O extends PageDiagnosticOp>(
  ctx: DispatchCtx,
  params: { targetId?: unknown } | undefined,
  op: O,
) {
  const targetId = targetIdOf(params);
  type Reply = QueryDomResult<O> | { error: string };
  const ask = async (t: TargetState): Promise<Reply | null> => {
    if (t.type !== "page") return null;
    if (!t.pageScript) return { error: "no PageScript" };
    try {
      return await stubQueryDom(t.pageScript, op, {});
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  };
  if (targetId === null) {
    const byTarget: Record<string, Reply | null> = {};
    for (const t of ctx.browser.targets.values()) {
      if (t.type !== "page") continue;
      byTarget[t.targetId] = await ask(t);
    }
    return { byTarget };
  }
  const target = ctx.browser.targets.get(targetId);
  if (!target) return { error: "target not found" };
  // A named value: `{}` written in the union would read as { byTarget?: undefined }, which shares
  // no property with an all-optional reply type.
  const nothing: Record<string, never> = {};
  return (await ask(target)) ?? nothing;
}
