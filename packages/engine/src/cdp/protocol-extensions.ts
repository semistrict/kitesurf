// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

import type { Protocol } from "devtools-protocol";
import type {
  BoaCollectStats as PageScriptBoaCollectStats,
  FontFaces as PageScriptFontFaces,
  PageScriptGauges,
} from "@kitesurf/jsrpc-types/query-dom";
import "devtools-protocol/types/protocol-mapping";

/**
 * Fields Kitesurf sends in the reply of a command the protocol gives no result, by method.
 * CdpReplyBody reads it; any other such command answers exactly {}.
 */
export interface CdpResultlessReplyExtensions {
  // A reload answers with the navigation it starts.
  "Page.reload": Protocol.Page.NavigateResponse;
  "Page.setDocumentContent": Protocol.Page.SetDocumentContentResponse;
}

declare module "devtools-protocol" {
  namespace Protocol {
    namespace DOM {
      interface GetOuterHTMLRequest {
        includeDoctype?: boolean;
      }
      interface QuerySelectorResponse {
        error?: string;
      }
    }
    namespace Page {
      interface CaptureScreenshotRequest {
        omitBackground?: boolean;
      }
      interface PrintToPDFRequest {
        omitBackground?: boolean;
      }
      interface PrintToPDFResponse {
        error?: string;
      }
      interface SetDocumentContentResponse {
        error?: string;
      }
      interface NavigateRequest {
        _kitesurfInternal?: boolean;
        _kitesurfPostData?: string;
        _kitesurfPostContentType?: string;
        _kitesurfLoaderId?: string;
        /**
         * Origin of the document that initiated a page-started navigation. Absent for a
         * browser/CDP-started navigation; the literal "null" for an opaque page initiator.
         */
        _kitesurfInitiatorOrigin?: string;
        /** A followed link's own referrer policy, which overrides its document's. */
        _kitesurfReferrerPolicy?: string;
        /** What in the page started the navigation; absent when the client did. */
        _kitesurfStartedBy?: "input" | "script";
      }
      interface StartScreencastRequest {
        minFrameIntervalMs?: integer;
        maxInFlight?: integer;
        maxFramesInFlight?: integer;
      }
    }

    namespace WebMCP {
      // ToolAnnotations hints newer than the pinned devtools-protocol.
      interface Annotation {
        consequential?: boolean;
        debugging?: boolean;
      }
    }

    namespace Kitesurf {
      type LayoutMode = "full" | "off";

      interface TargetScopedRequest {
        targetId?: Target.TargetID;
      }

      interface GetMemoryStatsRequest extends TargetScopedRequest {
        /** Reset only the PageScript allocator's diagnostic peak window before reading it. */
        resetPeak?: boolean;
      }

      /** Reply of the per-target methods that fan out without a `targetId`. */
      interface ByTargetResponse<T> {
        byTarget: Record<Target.TargetID, T | null>;
      }

      interface GetSessionInfoResponse {
        sessionId: string;
        entrypoint: string;
        connectionMode: "page" | "browser";
        environment: string;
        buildVersion: string;
        colo: string;
      }

      interface SetLayoutModeRequest extends TargetScopedRequest {
        mode?: string;
      }

      type SetLayoutModeResponse =
        | { mode: LayoutMode; scope: "browser"; targets: Target.TargetID[] }
        | {
            mode: LayoutMode;
            scope: "target";
            targetId: Target.TargetID;
            error?: string;
          };

      interface GetLayoutModeResponse {
        mode: string;
        error?: string;
      }

      interface GetRendererInfoResponse {
        enabled: boolean;
        active: boolean;
        framesRendered: number;
        partialFramesRendered: number;
        relaunchCount: number;
        rendererWasmBytes: number | null;
        rendererWasmDeltaBytes: number | null;
        initialRes: string | null;
        partialRaster: boolean;
      }

      interface SetPartialRasterRequest {
        enabled?: boolean;
      }

      interface SetPartialRasterResponse {
        enabled: boolean;
      }

      interface DisposeRendererResponse {
        disposed: boolean;
      }

      type NavigatePhases = Record<string, number>;

      type GetNavigatePhasesResponse =
        | ByTargetResponse<NavigatePhases>
        | { phases: NavigatePhases | null; error?: string };

      interface PendingCriticalResources {
        pending: boolean;
        error?: string;
      }

      type HasPendingCriticalResourcesResponse =
        | ByTargetResponse<PendingCriticalResources>
        | PendingCriticalResources
        | Record<string, never>;

      /** Page position and the DOM mutation counter, read without a full DOM walk. */
      interface GetPageStateResponse {
        /** Increments on every DOM mutation; compare two reads to detect a change. */
        seq?: integer;
        scrollX?: number;
        scrollY?: number;
        href?: string;
        title?: string;
        error?: string;
      }

      interface SetControlValueRequest extends TargetScopedRequest {
        /** A `DOM.NodeId` from the current document. */
        nodeId: DOM.NodeId;
        /** A string, a boolean for a checkbox or radio, or strings for `<select multiple>`. */
        value: unknown;
      }

      interface SetControlValueResponse {
        changed: boolean;
        /** The control's `value` after the write. */
        value?: string;
        error?: string;
      }

      interface MarkPaintDamageResponse {
        error?: string;
      }

      interface GetPaintDamageSinceRequest extends TargetScopedRequest {
        /**
         * Leave out this node, its subtree and its ancestors, such as the control a client just
         * used, whose hover and focus restyle would otherwise always show.
         */
        excludeNodeId?: DOM.NodeId;
      }

      interface GetPaintDamageSinceResponse {
        /** Nodes whose painted output changed since `Kitesurf.markPaintDamage`. */
        nodeIds: DOM.NodeId[];
        /** More nodes changed than the report holds. */
        overflow: boolean;
        error?: string;
      }

      interface MemoryStats extends PageScriptGauges {
        wasmBytes?: number;
        wasmInitialBytes?: number;
        wasmDeltaBytes?: number;
        frameWasmBytes?: number;
        frameWasmDeltaBytes?: number;
      }

      interface GetMemoryStatsResponse extends MemoryStats {
        byTarget?: Record<Target.TargetID, MemoryStats | null>;
        engine?: {
          wasmBytes: number;
          wasmInitialBytes: number;
          wasmDeltaBytes: number;
          retainedBodyBytes: number;
          retainedBodyBytesIsolate: number;
          retainedRequestCount: number;
          retainedImageBytes: number;
          retainedImageCount: number;
          fontAssetCacheBytes: number;
          accountedBytes: number;
        };
        renderer?: {
          wasmBytes: number;
          wasmInitialBytes: number;
          wasmDeltaBytes: number;
        };
        isolatesKilled?: number;
        total?: {
          bytes: number;
          deltaBytes: number;
          engineBytes: number;
          pageScriptBytes: number;
          rendererBytes: number;
        };
      }

      // A cookie as playwright's storageState holds it, in Chrome's CDP spelling: `expires` is
      // Unix seconds or -1 for a session cookie, and a leading dot on `domain` makes a domain
      // cookie. A cookie gives either `url` or `domain` and `path`.
      interface StorageStateCookie {
        name: string;
        value: string;
        url?: string;
        domain?: string;
        path?: string;
        expires?: number;
        httpOnly?: boolean;
        secure?: boolean;
        sameSite?: "Strict" | "Lax" | "None";
      }

      interface StorageStateOrigin {
        /** An http(s) origin, such as `https://example.com`. */
        origin: string;
        localStorage: Array<{ name: string; value: string }>;
      }

      /** playwright's storageState file. Kitesurf ignores the fields it does not keep. */
      interface StorageState {
        cookies?: StorageStateCookie[];
        origins?: StorageStateOrigin[];
      }

      interface SetStorageStateRequest {
        storageState: StorageState;
        /** The default browser context when absent. */
        browserContextId?: Browser.BrowserContextID;
      }

      // Patterns are JS RegExp syntax, non-unicode and flagless. Lookaround, backreferences,
      // octal escapes, repeats over 1000 and expansions past 8192 steps are refused, and at most
      // 32 patterns of 500 chars each are accepted. One refused pattern rejects the call and
      // keeps the previous filters. Cost is linear in URL x pattern size; URLs are unbounded.
      interface SetOutboundFiltersRequest {
        allowRequestPattern?: string[];
        rejectRequestPattern?: string[];
        allowResourceTypes?: string[];
        rejectResourceTypes?: string[];
      }

      type SetOutboundFiltersResponse = { ok: true } | { ok: false; error: string };

      interface GetScreencastStatusResponse {
        active?: boolean;
        framesDropped?: integer;
        lastError?: string;
        inFlight?: integer;
        targetId?: Target.TargetID;
        targetUrl?: string;
        hasPageScript?: boolean;
        generation?: integer;
        pageTargets?: integer;
        error?: string;
      }

      interface GetConnectionInfoResponse {
        connectionId: string;
      }

      type PageDiagnosticResponse<T extends { error?: string }> = ByTargetResponse<T> | T;

      type FontFaces = PageScriptFontFaces;
      type BoaCollectStats = PageScriptBoaCollectStats;

      type OpaqueDiagnostic = Record<string, unknown> & { error?: string };
    }
  }
}

declare module "devtools-protocol/types/protocol-mapping" {
  namespace ProtocolMapping {
    // Commands an embedder declares for its command extension join Commands as well, so
    // kitesurf.ts requires a handler only for the ones named here.
    interface Commands extends KitesurfCommands {}

    interface KitesurfCommands {
      "Kitesurf.getSessionInfo": {
        paramsType: [];
        returnType: Protocol.Kitesurf.GetSessionInfoResponse;
      };
      "Kitesurf.setLayoutMode": {
        paramsType: [Protocol.Kitesurf.SetLayoutModeRequest?];
        returnType: Protocol.Kitesurf.SetLayoutModeResponse;
      };
      "Kitesurf.getLayoutMode": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.GetLayoutModeResponse;
      };
      "Kitesurf.getRendererInfo": {
        paramsType: [];
        returnType: Protocol.Kitesurf.GetRendererInfoResponse;
      };
      "Kitesurf.setPartialRaster": {
        paramsType: [Protocol.Kitesurf.SetPartialRasterRequest?];
        returnType: Protocol.Kitesurf.SetPartialRasterResponse;
      };
      "Kitesurf.disposeRenderer": {
        paramsType: [];
        returnType: Protocol.Kitesurf.DisposeRendererResponse;
      };
      "Kitesurf.getNavigatePhases": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.GetNavigatePhasesResponse;
      };
      "Kitesurf.hasPendingCriticalResources": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.HasPendingCriticalResourcesResponse;
      };
      "Kitesurf.getPageState": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.GetPageStateResponse;
      };
      "Kitesurf.setControlValue": {
        paramsType: [Protocol.Kitesurf.SetControlValueRequest];
        returnType: Protocol.Kitesurf.SetControlValueResponse;
      };
      "Kitesurf.markPaintDamage": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.MarkPaintDamageResponse;
      };
      "Kitesurf.getPaintDamageSince": {
        paramsType: [Protocol.Kitesurf.GetPaintDamageSinceRequest?];
        returnType: Protocol.Kitesurf.GetPaintDamageSinceResponse;
      };
      "Kitesurf.getMemoryStats": {
        paramsType: [Protocol.Kitesurf.GetMemoryStatsRequest?];
        returnType: Protocol.Kitesurf.GetMemoryStatsResponse;
      };
      "Kitesurf.setStorageState": {
        paramsType: [Protocol.Kitesurf.SetStorageStateRequest];
        returnType: void;
      };
      "Kitesurf.setOutboundFilters": {
        paramsType: [Protocol.Kitesurf.SetOutboundFiltersRequest?];
        returnType: Protocol.Kitesurf.SetOutboundFiltersResponse;
      };
      "Kitesurf.getScreencastStatus": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.GetScreencastStatusResponse;
      };
      "Kitesurf.getConnectionInfo": {
        paramsType: [];
        returnType: Protocol.Kitesurf.GetConnectionInfoResponse;
      };
      "Kitesurf.getFontFaces": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.PageDiagnosticResponse<Protocol.Kitesurf.FontFaces>;
      };
      "Kitesurf.boaForceCollect": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.PageDiagnosticResponse<Protocol.Kitesurf.BoaCollectStats>;
      };
      "Kitesurf.getMemprofDump": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.PageDiagnosticResponse<Protocol.Kitesurf.OpaqueDiagnostic>;
      };
      "Kitesurf.resetMemprof": {
        paramsType: [Protocol.Kitesurf.TargetScopedRequest?];
        returnType: Protocol.Kitesurf.PageDiagnosticResponse<Protocol.Kitesurf.OpaqueDiagnostic>;
      };
    }
  }
}
