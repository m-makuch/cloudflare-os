import type { AuthenticatedApi } from "@gadgets/workshop-shared/api";
import type { RpcStub } from "capnweb";
import { describe, expect, it, vi } from "vitest";
import type { InboxSetupStatus } from "../../../../bundled-blueprints/blueprints/workers-issues/files/lib/protocol";
import { workerIssueAutomationUrl } from "../../../../gatekeeper-cloudflare/src/worker-resource-urls";
import { enableWorkerIssueAutomation, type IssueInvestigationSettings } from "./enableWorkerIssueAutomation";

const accountId = "a".repeat(32);
const workerName = "checkout";
const primary = { workerName, trigger: "occurrences", value: 1 } as const;
const recurrence = { workerName, trigger: "recurrence", value: 24 } as const;
const primaryBinding = "CLOUDFLARE_NOTIFICATIONS";
const extraBinding = "WORKER_ISSUE_RECURRENCE_24";
const ai = { modelId: "model", automatic: true, maxDurationMs: 300_000 };
const disposable = <T extends object>(target: T) => Object.assign(target, { [Symbol.dispose]() {} });

function fixture({ existing = true, legacy = false, latest = true, active = false } = {}) {
  const metadata = { id: "inbox", defaultGadgetId: 1 };
  const hooks = active ? [{ id: 10, gadgetId: 1, gatekeeperId: 2, enabled: true }] : [];
  const scope: InboxSetupStatus = {
    ...(existing ? { accountId, workerName } : {}),
    ...(latest ? { canAddManagedAutomation: true } : {}),
    investigationsEnabled: false,
    investigatorReady: false,
    releasesReady: false,
    backgroundChecks: false,
  };
  const makeResource = (id: number, resourceUrl: string, resourceTypeId: string) => disposable({
    getId: async () => id,
    remove: vi.fn<() => Promise<void>>(async () => {}),
    getCreationSpec: async () => ({ type: "gatekeeper", vendorId: "cloudflare", resourceTypeId, resourceUrl }),
  });
  const initial = legacy ? makeResource(2, `https://dash.cloudflare.com/${accountId}/notifications`, "notifications")
    : makeResource(2, workerIssueAutomationUrl(accountId, primary), "worker-issue-automation");
  const extra = makeResource(3, workerIssueAutomationUrl(accountId, recurrence), "worker-issue-automation");
  const telemetry = makeResource(4, "", "worker-observability");
  const spawner = makeResource(5, "", "spawner");
  const resources = new Map([initial, extra, telemetry, spawner].map((resource, index) => [index + 2, resource]));
  const bindings = new Map([[primaryBinding, 2]]);
  const register = async (gatekeeperId: number) => {
    hooks.push({ id: hooks.length + 10, gadgetId: 1, gatekeeperId, enabled: false });
  };
  const inbox = disposable({
    getSetupStatus: async () => ({ ...scope }),
    initializeFromConnection: vi.fn<() => Promise<boolean>>(async () => {
      if (!hooks.some(hook => hook.gatekeeperId === 2)) await register(2);
      Object.assign(scope, { accountId, workerName });
      return true;
    }),
    registerAutomationHook: vi.fn<(name: string) => Promise<void>>(async name => register(bindings.get(name)!)),
    enableInvestigations: vi.fn<() => Promise<void>>(async () => { scope.investigationsEnabled = true; }),
    disableInvestigations: vi.fn<() => Promise<void>>(async () => { scope.investigationsEnabled = false; }),
  });
  const gadget = disposable({
    getBinding: async (name: string) => resources.get(bindings.get(name)!),
    connectToGadget: async () => inbox,
    listBindings: async () => [...bindings].map(([name, target]) => ({ name, target })),
    bind: vi.fn<(name: string, id: number) => Promise<void>>(async (name, id) => {
      bindings.set(name, id);
      if (id === 5) Object.assign(scope, {
        investigatorReady: true,
        investigator: { modelId: ai.modelId, modelName: "Model", maxDurationMs: ai.maxDurationMs },
      });
    }),
  });
  const activate = async (id: number) => { hooks.find(hook => hook.id === id)!.enabled = true; };
  const workspace = disposable({
    getMetadata: async () => metadata,
    getGadget: async () => gadget,
    setTitle: vi.fn<() => Promise<void>>(async () => {}),
    listHooks: async () => hooks.map(hook => ({ ...hook })),
    newGatekeeper: vi.fn<(id: number, url: string) => Promise<typeof extra>>(async (_id, url) => url.includes("/issues/automation/") ? extra : telemetry),
    newAgentSpawnerGatekeeper: vi.fn<(config: object) => Promise<typeof spawner>>(async () => spawner),
    enableHook: vi.fn<typeof activate>(activate),
  });
  const api = {
    // The listing may have only the directory record; getMetadata() reports the live gadget ID.
    listWorkspaces: async () => existing ? [{ id: metadata.id }] : [],
    openWorkspace: vi.fn<() => Promise<typeof workspace>>(async () => workspace),
    newWorkspaceFromBlueprint: vi.fn<() => Promise<typeof workspace>>(async () => workspace),
  };
  const run = (config = primary as typeof primary | typeof recurrence, settings?: IssueInvestigationSettings, resume?: string) =>
    enableWorkerIssueAutomation(api as unknown as RpcStub<AuthenticatedApi>, 7, accountId, config, settings, resume, vi.fn<(id: string) => void>());
  return { api, workspace, gadget, inbox, hooks, activate, run, extra, telemetry, spawner };
}

describe("enable Worker issue automation", () => {
  it.each([false, true])("reuses one inbox and one hook across retries (legacy destination: %s)", async legacy => {
    const f = fixture({ legacy, active: true });
    f.workspace.enableHook.mockRejectedValueOnce(new Error("Provider unavailable"));
    await expect(f.run(recurrence)).rejects.toThrow("Provider unavailable");
    expect(f.hooks.map(hook => hook.enabled)).toEqual([true, false]);
    expect(await f.run(recurrence, undefined, "inbox")).toBe("inbox");
    expect(await f.run(recurrence)).toBe("inbox");
    expect(f.hooks.map(hook => hook.enabled)).toEqual([true, true]);
    expect(f.workspace.newGatekeeper).toHaveBeenCalledExactlyOnceWith(7, workerIssueAutomationUrl(accountId, recurrence));
    expect(f.inbox.registerAutomationHook).toHaveBeenCalledExactlyOnceWith(extraBinding);
    expect(f.api.newWorkspaceFromBlueprint).not.toHaveBeenCalled();
  });

  it("supports a v4 primary trigger and requires a blueprint update for additional triggers", async () => {
    const f = fixture({ latest: false });
    await expect(f.run(recurrence)).rejects.toThrow("Update this inbox");
    expect(await f.run()).toBe("inbox");
    expect(f.hooks.map(hook => hook.enabled)).toEqual([true]);
    expect(f.workspace.newGatekeeper).not.toHaveBeenCalled();
  });

  it("sets up AI before activation and adopts an enable that committed before its reply was lost", async () => {
    const f = fixture({ existing: false });
    f.workspace.enableHook.mockImplementationOnce(async id => {
      expect(f.inbox.enableInvestigations).toHaveBeenCalledOnce();
      await f.activate(id);
      throw new Error("Connection lost");
    });
    expect(await f.run(primary, ai)).toBe("inbox");
    expect(f.workspace.newAgentSpawnerGatekeeper).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      modelId: ai.modelId, maxDurationMs: ai.maxDurationMs, env: { WORKER_OBSERVABILITY: 4 },
    }));
    await expect(f.run(recurrence, undefined, "inbox")).rejects.toThrow("AI settings differ");
    expect(f.inbox.registerAutomationHook).not.toHaveBeenCalled();
    expect(f.inbox.disableInvestigations).not.toHaveBeenCalled();
  });

  it("removes the new investigator and telemetry after a definite bind failure", async () => {
    const f = fixture({ existing: false });
    f.gadget.bind.mockRejectedValueOnce(new Error("Bind refused"));
    await expect(f.run(primary, ai)).rejects.toThrow("Bind refused");
    expect(f.spawner.remove).toHaveBeenCalledOnce();
    expect(f.telemetry.remove).toHaveBeenCalledOnce();
    expect(f.workspace.enableHook).not.toHaveBeenCalled();
  });
});
