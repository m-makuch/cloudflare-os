import type { RpcStub } from "capnweb";
import type { AuthenticatedApi, GadgetClient, GatekeeperClient, Overseer } from "@gadgets/workshop-shared/api";
import {
  parseWorkerIssueAutomationUrl,
  workerIssueAutomationUrl,
  workerObservabilityUrl,
  type WorkerIssueAutomation,
} from "../../../../gatekeeper-cloudflare/src/worker-resource-urls";
import type { WorkerIssueInbox } from "../../../../bundled-blueprints/blueprints/workers-issues/files/lib/protocol";

export const WORKER_ISSUE_INBOX_BLUEPRINT = "automation.workers-issues";
const PRIMARY = "CLOUDFLARE_NOTIFICATIONS";

export type IssueInvestigationSettings = {
  modelId: string;
  maxDurationMs?: number;
  automatic: boolean;
};

type ResourceHandle = Pick<RpcStub<GatekeeperClient<never>>, "getId" | "remove">;

async function getInboxConnection(
  gatekeeper: Pick<RpcStub<GatekeeperClient<never>>, "getCreationSpec">,
  accountId: string,
  workerName: string,
) {
  const spec = await gatekeeper.getCreationSpec();
  if (spec.type !== "gatekeeper" || spec.vendorId !== "cloudflare" || !spec.resourceUrl) return;
  if (spec.resourceTypeId === "worker-issue-automation") {
    const managed = parseWorkerIssueAutomationUrl(spec.resourceUrl);
    if (managed?.accountId === accountId && managed.issueAutomation.workerName === workerName) return { managed };
  } else if (spec.resourceTypeId === "notifications" &&
      spec.resourceUrl === `https://dash.cloudflare.com/${accountId}/notifications`) {
    return { managed: null };
  }
}

/** Use the bound resource and inbox scope so renaming an inbox does not create a duplicate. */
async function findInbox(api: RpcStub<AuthenticatedApi>, accountId: string, workerName: string) {
  const workspaces = (await api.listWorkspaces()).filter(w => !w.owner);
  let found: string | undefined;
  for (let offset = 0; offset < workspaces.length; offset += 6) {
    const matches = await Promise.all(workspaces.slice(offset, offset + 6).map(async w => {
      using workspace = await api.openWorkspace(w.id);
      // The user directory can list an owned workspace without its default gadget ID.
      const metadata = await workspace.getMetadata();
      if (metadata.owner || metadata.defaultGadgetId === undefined) return false;
      using gadget = await workspace.getGadget(metadata.defaultGadgetId);
      using gatekeeper = await gadget.getBinding(PRIMARY);
      const connection = gatekeeper && await getInboxConnection(gatekeeper, accountId, workerName);
      if (!connection) return false;
      using inbox = (await gadget.connectToGadget()) as RpcStub<WorkerIssueInbox>;
      const scope = await inbox.getSetupStatus();
      return (connection.managed && scope.accountId === undefined) ||
        (scope.accountId === accountId && scope.workerName === workerName);
    }));
    for (const [i, matched] of matches.entries()) {
      if (!matched) continue;
      if (found) throw new Error("Multiple inboxes already exist for this Worker. Choose which one to keep before adding automations.");
      found = workspaces[offset + i]!.id;
    }
  }
  return found;
}

/** A failed bind may have committed; remove resources only after reading back a definite failure. */
async function bindNewResource(
  gadget: RpcStub<GadgetClient>, name: string, target: ResourceHandle,
  dependency?: ResourceHandle,
) {
  let id;
  try {
    id = await target.getId();
  } catch (error) {
    await target.remove().then(() => dependency?.remove()).catch(() => {});
    throw error;
  }
  try {
    await gadget.bind(name, id);
  } catch (error) {
    // If this read fails, keep both resources: they may be in use.
    const bindings = await gadget.listBindings();
    if (bindings.some(binding => binding.target === id)) {
      if (bindings.some(binding => binding.name === name && binding.target === id)) return id;
    } else {
      await target.remove().then(() => dependency?.remove()).catch(() => {});
    }
    throw error;
  }
  return id;
}

async function bindInvestigator(workspace: RpcStub<Overseer>, gadget: RpcStub<GadgetClient>,
  connectionId: number, accountId: string, workerName: string, ai: IssueInvestigationSettings,
) {
  using telemetry = await workspace.newGatekeeper(connectionId, workerObservabilityUrl(accountId, workerName));
  if (!telemetry) throw new Error("Could not connect Worker telemetry.");
  const makeInvestigator = async () => workspace.newAgentSpawnerGatekeeper({
    displayName: "Worker issue investigator",
    modelId: ai.modelId,
    ...(ai.maxDurationMs === undefined ? {} : { maxDurationMs: ai.maxDurationMs }),
    env: { WORKER_OBSERVABILITY: await telemetry.getId() },
  });
  using investigator = await makeInvestigator().catch(async error => {
    await telemetry.remove().catch(() => {});
    throw error;
  });
  await bindNewResource(gadget, "INVESTIGATOR", investigator, telemetry);
}

/** Finish one explicit approval from the configurator. This is safe to retry for a known workspace. */
export async function enableWorkerIssueAutomation(
  api: RpcStub<AuthenticatedApi>,
  connectionId: number,
  accountId: string,
  config: WorkerIssueAutomation,
  ai: IssueInvestigationSettings | undefined,
  resumeWorkspace: string | undefined,
  onWorkspace: (id: string) => void,
): Promise<string> {
  const run = async () => {
    const resourceUrl = workerIssueAutomationUrl(accountId, config);
    const workspaceId = resumeWorkspace ?? await findInbox(api, accountId, config.workerName);
    using workspace = workspaceId ? await api.openWorkspace(workspaceId)
      : await api.newWorkspaceFromBlueprint(WORKER_ISSUE_INBOX_BLUEPRINT, {
          [PRIMARY]: { type: "gatekeeper", accountId: connectionId, resourceUrl },
        });
    const metadata = await workspace.getMetadata();
    onWorkspace(metadata.id);
    if (metadata.defaultGadgetId === undefined || metadata.owner) throw new Error("The inbox workspace is unavailable.");
    if (!workspaceId) await workspace.setTitle(`${config.workerName} issue inbox`);
    const gadgetId = metadata.defaultGadgetId;
    using gadget = await workspace.getGadget(gadgetId);
    using primary = await gadget.getBinding(PRIMARY);
    if (!primary) throw new Error("The inbox's notification connection is missing.");
    const connection = await getInboxConnection(primary, accountId, config.workerName);
    if (!connection) {
      throw new Error("This inbox is configured for a different Worker.");
    }
    const bindingName = connection.managed && workerIssueAutomationUrl(accountId, connection.managed.issueAutomation) === resourceUrl
      ? PRIMARY : `WORKER_ISSUE_${config.trigger.toUpperCase()}_${config.value}`;
    using initialInbox = (await gadget.connectToGadget()) as RpcStub<WorkerIssueInbox>;
    const setup = await initialInbox.getSetupStatus();
    if ((!connection.managed || setup.accountId !== undefined) &&
        (setup.accountId !== accountId || setup.workerName !== config.workerName)) {
      throw new Error("This inbox is configured for a different Worker.");
    }
    if (bindingName !== PRIMARY && !setup.canAddManagedAutomation) {
      throw new Error("Update this inbox from the Worker Issue Inbox blueprint before adding another automation.");
    }
    if (setup.fixes) throw new Error("This inbox has AI fixes enabled. Review its existing AI setup before adding an automation.");
    const existingHooks = await workspace.listHooks();
    const hasActiveHook = existingHooks.some(hook => hook.gadgetId === gadgetId && hook.enabled);
    const sameInvestigator = ai
      ? setup.investigator?.modelId === ai.modelId && setup.investigator?.maxDurationMs === (ai.maxDurationMs ?? null)
      : !setup.investigatorReady;
    if ((!sameInvestigator && (setup.investigatorReady || hasActiveHook)) ||
        (hasActiveHook && setup.investigationsEnabled !== Boolean(ai?.automatic))) {
      throw new Error("The AI settings differ from this inbox's existing settings. Use its current settings or update them in the inbox first.");
    }
    if (connection.managed && !await initialInbox.initializeFromConnection()) {
      throw new Error("This inbox is not configured for managed Worker issue automations.");
    }

    let notificationId = await primary.getId();
    if (bindingName !== PRIMARY) {
      using existing = await gadget.getBinding(bindingName);
      if (existing) {
        const existingSpec = await existing.getCreationSpec();
        if (existingSpec.type !== "gatekeeper" || existingSpec.vendorId !== "cloudflare" ||
            existingSpec.resourceTypeId !== "worker-issue-automation" || existingSpec.resourceUrl !== resourceUrl) {
          throw new Error("The requested automation binding is already in use.");
        }
        notificationId = await existing.getId();
      } else {
        using extra = await workspace.newGatekeeper(connectionId, resourceUrl);
        if (!extra) throw new Error("Could not connect the additional automation.");
        notificationId = await bindNewResource(gadget, bindingName, extra);
      }
    }

    const findHook = async () => (await workspace.listHooks()).find(
      h => h.gadgetId === gadgetId && h.gatekeeperId === notificationId,
    );
    let hook = await findHook();
    if (!hook) {
      if (!setup.canAddManagedAutomation) {
        throw new Error("Update this inbox from the Worker Issue Inbox blueprint to register its automation again.");
      }
      using inbox = (await gadget.connectToGadget()) as RpcStub<WorkerIssueInbox>;
      try {
        await inbox.registerAutomationHook(bindingName);
      } catch (error) {
        if (!(await findHook())) throw error;
      }
      hook = await findHook();
    }
    if (!hook) throw new Error("The notification hook was not registered.");
    if (hook.enabled) return metadata.id;

    // Set the investigation mode before the first notification can arrive.
    if (ai && !sameInvestigator) await bindInvestigator(workspace, gadget, connectionId, accountId, config.workerName, ai);
    if (setup.investigationsEnabled !== Boolean(ai?.automatic)) {
      using configuredInbox = (await gadget.connectToGadget()) as RpcStub<WorkerIssueInbox>;
      if (ai?.automatic) await configuredInbox.enableInvestigations();
      else await configuredInbox.disableInvestigations();
    }
    try {
      await workspace.enableHook(hook.id);
    } catch (error) {
      if (!(await findHook())?.enabled) throw error;
      return metadata.id;
    }
    if (!(await findHook())?.enabled) throw new Error("The notification hook did not become active.");
    return metadata.id;
  };
  // Serialize setup for the same Worker across tabs of this OS origin.
  const locks = globalThis.navigator?.locks;
  return locks ? locks.request(`worker-issue-inbox:${accountId}:${config.workerName}`, run) : run();
}
