import type { ConfiguratorUIHostContext, ConfiguratorUIResourceContext, ConfiguratorUISpec, ConfiguratorUIValues } from "../index.ts";
import type { ConfiguratorStore } from "./store.ts";

/**
 * One running configurator: the gatekeeper's module, its `ui` capability, its state, and whether
 * what it currently shows can be trusted to describe what would be collected.
 */
export type ConfiguratorSession<TUI = unknown> = ConfiguratorUIHostContext & {
  spec: ConfiguratorUISpec<TUI>;
  ui: TUI;
  store: ConfiguratorStore;
  /** The render context's `ensureResources`: the host's, for the account the frame was opened on. */
  ensureResources(resourceUrlPatterns: string[]): Promise<boolean>;
  /** The module's `render` or `isReady` threw for the current state. */
  renderFailed: boolean;
  /** A runtime component threw while rendering the module's tree. */
  treeFailed: boolean;
  /** What the module's `isReady` said of the current state; true when it has none. */
  moduleReady: boolean;
  /**
   * Tells the host whether `Add connection` may be enabled, from the fields above and the store.
   * Called by whatever changes one of them, in any order: each call reads them all.
   */
  postReadiness(): void;
};

/**
 * Why the host may not collect now, or null when it may: readiness is this being null. The render
 * fields describe the last commit, which follows a change to the values within a microtask, so a
 * message from the host, which can ask to collect, always finds them current.
 */
const refusal = (session: ConfiguratorSession): string | null => {
  if (session.renderFailed || session.treeFailed) return "Configurator failed to render its current state.";
  const [hold] = session.store.getState().holds.values();
  if (hold !== undefined) return hold;
  return session.moduleReady ? null : "Configurator is not ready.";
};

/** Creates a session whose readiness reports reach the host once per change. */
export const createSession = <TUI,>(
  init: Pick<ConfiguratorSession<TUI>, "spec" | "ui" | "store" | "ensureResources" | "acceptedResourceUrlPatterns" | "acceptsResourceBatch">,
  setSelectionReady: (ready: boolean) => void,
): ConfiguratorSession<TUI> => {
  let lastPosted: boolean | undefined;
  const session: ConfiguratorSession<TUI> = {
    ...init,
    renderFailed: false,
    treeFailed: false,
    moduleReady: false,
    postReadiness() {
      const ready = refusal(session) === null;
      if (ready === lastPosted) return;
      lastPosted = ready;
      setSelectionReady(ready);
    },
  };
  return session;
};

const assertCollectable = (session: ConfiguratorSession): void => {
  const reason = refusal(session);
  if (reason !== null) throw new Error(reason);
};

/** Whether two value sets hold the same fields with the same values. */
const sameValues = (a: ConfiguratorUIValues, b: ConfiguratorUIValues): boolean => {
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(key => key in b && a[key] === b[key]);
};

/**
 * The resource URL for the values on screen. Refuses whatever readiness withholds (the render
 * failed, a field holds collection, or the module does not call the values ready), and values that
 * changed while the module's `resourceUrl` was computing it. A redraw that left every value as it
 * was (a module calling `setValues({})` when state of its own changed) is not a change.
 */
const collect = async <T>(session: ConfiguratorSession, get: (context: ConfiguratorUIResourceContext<unknown>) => T | Promise<T>): Promise<T> => {
  assertCollectable(session);
  const renderedValues = session.store.getState().values;
  const { ui, acceptedResourceUrlPatterns, acceptsResourceBatch } = session;
  const result = await get({ values: renderedValues, ui, acceptedResourceUrlPatterns, acceptsResourceBatch });
  assertCollectable(session);
  if (!sameValues(session.store.getState().values, renderedValues)) {
    throw new Error("Configurator changed while its resource URL was being collected. Please try again.");
  }
  return result;
};

const isResourceUrl = (value: unknown): value is string => typeof value === "string" && value.length > 0;

/** Collect the selection for an ordinary, single-resource host. */
export const collectResourceUrl = async (session: ConfiguratorSession): Promise<string> => {
  if (session.acceptsResourceBatch) throw new Error("Configurator is in batch mode.");
  const resourceUrl = await collect(session, context => session.spec.resourceUrl(context));
  if (!isResourceUrl(resourceUrl)) {
    throw new Error("Configurator did not provide a resource URL.");
  }
  return resourceUrl;
};

/** Collect a batch only if the host and configurator have both opted in. */
export const collectResourceUrls = async (session: ConfiguratorSession): Promise<string[]> => {
  const { spec } = session;
  if (!session.acceptsResourceBatch || !spec.resourceUrls) throw new Error("Configurator is not in batch mode.");
  const urls = await collect(session, spec.resourceUrls.bind(spec));
  if (!Array.isArray(urls) || urls.length === 0 || !urls.every(isResourceUrl)) {
    throw new Error("Configurator did not provide a resource batch.");
  }
  return urls;
};
