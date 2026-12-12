// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
// https://opensource.org/licenses/Apache-2.0

// Loads each page and dedicated worker isolate from a loopback request that ends when
// the isolate is retired.

import { RpcTarget, WorkerEntrypoint } from "cloudflare:workers";
import type {
  OpenSessionInit,
  PageScriptEntrypoint,
  PageScriptMethod,
  PageScriptReply,
  PageScriptWireParams,
  WireMeta,
} from "@kitesurf/jsrpc-types/page-script";
import type {
  DedicatedWorkerEntrypointStub,
  OpenWorkerSessionInit,
  RetainedWorkerSession,
  WorkerStartParams,
  WorkerStartReply,
} from "@kitesurf/jsrpc-types/dedicated-worker";
import { releaseNavigateSource } from "@kitesurf/page-script/source-scan";
import type { RpcSessionCallable, RpcSessionEntrypoint } from "./page-script-rpc-session.ts";
import { addStaticPageModules } from "./page-script.ts";

/** One page isolate: per-navigation modules only, since the host adds the shared ones. */
export interface PageIsolateSpec {
  code: WorkerLoaderWorkerCode;
  entrypoint: string;
  props: Record<string, unknown>;
}

export interface WorkerIsolateSpec {
  code: WorkerLoaderWorkerCode;
  props: Record<string, unknown>;
}

export type WorkerSessionCallable = RetainedWorkerSession & Disposable;

export interface WorkerIsolateCallable {
  openSession(init: OpenWorkerSessionInit): Promise<WorkerSessionCallable>;
  killIsolate(reason?: string): Promise<unknown>;
  [Symbol.dispose]?: () => void;
}

// Intra-isolate handoff for pure module sources avoids JSRPC structured-cloning up to tens of MiB
// of prefetched scripts (which hits workerd's 32 MiB JSRPC argument cap on large pages), while I/O
// bindings (globalOutbound, tails, env) still travel over JSRPC into PageIsolateHost's IoContext.
const STASH_TTL_MS = 60_000;
const stashedPageModules = new Map<
  string,
  { modules: WorkerLoaderWorkerCode["modules"]; createdAt: number }
>();

export function stashPageModules(modules: WorkerLoaderWorkerCode["modules"]): string {
  const now = Date.now();
  for (const [key, entry] of stashedPageModules) {
    if (now - entry.createdAt > STASH_TTL_MS) stashedPageModules.delete(key);
  }
  const id = crypto.randomUUID();
  stashedPageModules.set(id, { modules, createdAt: now });
  return id;
}

export function dropStashedPageModules(id: string): void {
  stashedPageModules.delete(id);
}

// What a caller sees of the loopback export. Rpc.Provider loses generic call/reply correlation
// and annotates cloneable replies with Disposable, so this states the wire contract the engine
// relies on; PageIsolateHandle and WorkerIsolateHandle serve it at runtime.
export type PageIsolateHostExport = {
  open(
    spec: PageIsolateSpec,
    modulesId?: string,
  ): Promise<RpcSessionEntrypoint> & RpcSessionEntrypoint;
  openWorker(
    spec: WorkerIsolateSpec,
  ): Promise<WorkerIsolateCallable & Disposable> & WorkerIsolateCallable;
};

// A dynamic worker belongs to the IoContext of the request that loaded it, so the load runs in
// this loopback request instead of the caller's connection: the request stays open while the
// caller holds the returned handle, and disposing the handle ends it, releasing the isolate's
// heap, wasm memory and compiled code.
export class PageIsolateHost extends WorkerEntrypoint<{ LOADER: WorkerLoader }> {
  open(spec: PageIsolateSpec, modulesId?: string): PageIsolateHandle {
    if (modulesId !== undefined) {
      const entry = stashedPageModules.get(modulesId);
      stashedPageModules.delete(modulesId);
      if (!entry) throw new Error("PageIsolateHost.open: missing stashed page modules");
      spec.code.modules = entry.modules;
    }
    addStaticPageModules(spec.code.modules);
    const loaded = this.env.LOADER.load(spec.code).getEntrypoint<PageScriptEntrypoint>(
      spec.entrypoint,
      { props: spec.props },
    );
    // SAFETY: WorkerLoader follows the PageScript JSRPC contract, but Rpc.Provider loses generic
    // call/reply correlation and annotates cloneable reply objects with Disposable.
    // Runtime replies remain PageScriptReply data.
    // Verified by: packages/engine/test/e2e/demos/page-script-demo.e2e.test.ts.
    return new PageIsolateHandle(loaded as RpcSessionEntrypoint);
  }

  openWorker(spec: WorkerIsolateSpec): WorkerIsolateHandle {
    const loaded = this.env.LOADER.load(spec.code).getEntrypoint<DedicatedWorkerEntrypointStub>(
      "DedicatedWorker",
      { props: spec.props },
    );
    return new WorkerIsolateHandle(loaded);
  }
}

// Forwards the calls the engine makes on a page isolate. The engine holds only targets of this
// request, never a child stub passed through: workerd cancels a request as hung when stubs into it
// remain but nothing in it is pending, and a target here keeps it pending for as long as it lives.
export class PageIsolateHandle extends RpcTarget {
  private entrypoint: RpcSessionEntrypoint;
  private calls = new ChildCalls("page isolate");
  private killing: Promise<void> | null = null;

  constructor(entrypoint: RpcSessionEntrypoint) {
    super();
    this.entrypoint = entrypoint;
  }

  openSession(init: OpenSessionInit): Promise<PageSessionHandle> {
    const calls = this.calls;
    return calls
      .forward(() => this.entrypoint.openSession(init))
      .then((child) => new PageSessionHandle(calls, child));
  }

  // A second kill while the first waits on the child joins it, so the child gets one kill.
  killIsolate(reason?: string): Promise<void> {
    if (this.killing) return this.killing;
    const calls = this.calls;
    const why = reason || "generation retired";
    this.killing = settleKill(() => this.entrypoint.killIsolate?.(reason)).then(() =>
      calls.kill(why),
    );
    return this.killing;
  }

  [Symbol.dispose](): void {
    this.calls.releaseAll();
    disposeRpcValue(this.entrypoint);
  }
}

// The calls an isolate handle and its wrappers have in flight into the child, and the child
// stubs they own. A plain object, so none of it is reachable over RPC.
class ChildCalls {
  killed = false;
  private what: string;
  private reason = "";
  private inflight = new Set<(err: unknown) => void>();
  private releasers = new Set<() => void>();

  constructor(what: string) {
    this.what = what;
  }

  forward<T>(start: () => T | Promise<T>): Promise<T> {
    if (this.killed) return Promise.reject(this.killedError());
    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        this.inflight.delete(fail);
        reject(err);
      };
      this.inflight.add(fail);
      let reply: Promise<T>;
      try {
        reply = Promise.resolve(start());
      } catch (err) {
        fail(err);
        return;
      }
      reply.then((value) => {
        if (settled) {
          // The kill outran this reply; nobody will receive or dispose it.
          disposeRpcValue(value);
          return;
        }
        settled = true;
        this.inflight.delete(fail);
        resolve(value);
      }, fail);
    });
  }

  adopt(child: unknown, release: () => void): void {
    if (this.killed) {
      disposeRpcValue(child);
      throw this.killedError();
    }
    this.releasers.add(release);
  }

  forget(release: () => void): void {
    this.releasers.delete(release);
  }

  kill(reason: string): void {
    this.killed = true;
    this.reason = reason;
    const err = this.killedError();
    for (const fail of [...this.inflight]) fail(err);
    this.inflight.clear();
  }

  releaseAll(): void {
    for (const release of [...this.releasers]) release();
    this.releasers.clear();
  }

  private killedError(): Error {
    return new Error(`${this.what} killed (${this.reason})`);
  }
}

// workerd gives a reply object from the child a disposer, and passing it on would tell the engine
// to dispose a reply it gets as plain data. Replies carry no stubs, so the host disposes its copy.
function asDataReply<T>(reply: T): T {
  if (typeof reply === "object" && reply !== null && Object.hasOwn(reply, Symbol.dispose)) {
    disposeRpcValue(reply);
    Reflect.deleteProperty(reply, Symbol.dispose);
  }
  return reply;
}

function liveChild<T>(child: T | null, what: string): T {
  if (!child) throw new Error(`${what} already released`);
  return child;
}

// What PageSessionHandle serves; the engine receives a stub of it as an RpcSessionCallable.
type HostSession = Pick<RpcSessionCallable, "call" | "close">;

// Host-side view of the child's retained session; see PageIsolateHandle for why the engine does
// not get the child's stub itself.
export class PageSessionHandle extends RpcTarget implements HostSession {
  private calls: ChildCalls;
  private child: RpcSessionCallable | null;
  private release: () => void;

  constructor(calls: ChildCalls, child: RpcSessionCallable) {
    super();
    this.calls = calls;
    this.child = child;
    this.release = () => {
      const owned = this.child;
      this.child = null;
      calls.forget(this.release);
      disposeRpcValue(owned);
    };
    calls.adopt(child, this.release);
  }

  call<M extends PageScriptMethod>(
    method: M,
    params: PageScriptWireParams[M],
    meta: WireMeta,
  ): Promise<PageScriptReply<M>> {
    // Free this request's copy of the document once the child call has copied it, or once the
    // forward is abandoned before it reached the child.
    const freeDocument = () => {
      if (method !== "navigate") return;
      const html = (params as PageScriptWireParams["navigate"]).html;
      if (typeof html !== "string") releaseNavigateSource(html);
    };
    const sent = this.calls.forward(() => {
      const reply = liveChild(this.child, "PageScript session").call(method, params, meta);
      freeDocument();
      return reply;
    });
    sent.then(undefined, freeDocument);
    return sent.then(asDataReply);
  }

  close(): Promise<void> {
    return this.calls.forward(() => liveChild(this.child, "PageScript session").close());
  }

  [Symbol.dispose](): void {
    this.release();
  }
}

// The abort can drop the kill's reply, so the timer bounds the wait. Once the kill lands or the
// timer ends, the handle rejects the calls still forwarded to the child. The wait is shorter than
// the engine's 1s teardown grace, so the engine sees the kill settle before it disposes the handle.
export const KILL_REPLY_WAIT_MS = 750;

function settleKill(kill: () => unknown): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, KILL_REPLY_WAIT_MS);
    const done = () => {
      clearTimeout(timer);
      resolve();
    };
    try {
      Promise.resolve(kill()).then(done, done);
    } catch {
      done();
    }
  });
}

function disposeRpcValue(value: unknown): void {
  if (
    (typeof value !== "object" && typeof value !== "function") ||
    value === null ||
    !(Symbol.dispose in value)
  ) {
    return;
  }
  const dispose = (value as { [Symbol.dispose]?: unknown })[Symbol.dispose];
  if (typeof dispose === "function") {
    try {
      Reflect.apply(dispose, value, []);
    } catch {}
  }
}

// Forwards the calls the engine makes on a page's dedicated worker, as PageIsolateHandle does for
// the page, so the engine holds only targets of this request.
export class WorkerIsolateHandle extends RpcTarget {
  private entrypoint: Fetcher<DedicatedWorkerEntrypointStub>;
  private calls = new ChildCalls("worker isolate");
  private killing: Promise<void> | null = null;

  constructor(entrypoint: Fetcher<DedicatedWorkerEntrypointStub>) {
    super();
    this.entrypoint = entrypoint;
  }

  openSession(init: OpenWorkerSessionInit): Promise<WorkerSessionHandle> {
    const calls = this.calls;
    return calls
      .forward(() => this.entrypoint.openSession(init))
      .then((child) => new WorkerSessionHandle(calls, child));
  }

  killIsolate(reason?: string): Promise<void> {
    if (this.killing) return this.killing;
    const calls = this.calls;
    const why = reason || "worker terminated";
    this.killing = settleKill(() => this.entrypoint.killIsolate(reason)).then(() =>
      calls.kill(why),
    );
    return this.killing;
  }

  [Symbol.dispose](): void {
    this.calls.releaseAll();
    disposeRpcValue(this.entrypoint);
  }
}

export class WorkerSessionHandle extends RpcTarget implements RetainedWorkerSession {
  private calls: ChildCalls;
  private child: WorkerSessionCallable | null;
  private release: () => void;

  constructor(calls: ChildCalls, child: WorkerSessionCallable) {
    super();
    this.calls = calls;
    this.child = child;
    this.release = () => {
      const owned = this.child;
      this.child = null;
      calls.forget(this.release);
      disposeRpcValue(owned);
    };
    calls.adopt(child, this.release);
  }

  start(params: WorkerStartParams): Promise<WorkerStartReply> {
    return this.calls
      .forward(() => liveChild(this.child, "Worker session").start(params))
      .then(asDataReply);
  }

  deliverMessage(data: unknown): Promise<void> {
    return this.calls.forward(() => liveChild(this.child, "Worker session").deliverMessage(data));
  }

  close(): Promise<void> {
    return this.calls.forward(() => liveChild(this.child, "Worker session").close());
  }

  [Symbol.dispose](): void {
    this.release();
  }
}
