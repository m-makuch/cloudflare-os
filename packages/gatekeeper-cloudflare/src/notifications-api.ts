import { canonicalNotificationPolicy, notificationPolicyIdentity } from "./notification-policy.js";
import type { CloudflareNotificationPolicySettings } from "./types.js";
import { readTextCapped } from "@gadgets/gatekeeper-kit/response-body";
import { assertCloudflareAccountId, type WorkerIssueAutomation } from "./resources.js";

const API = "https://api.cloudflare.com/client/v4";

export type NotificationInstallation = { webhookId: string };
export type NotificationPolicy = { policyId: string };

/** A provider failure with numeric codes and a fixed operation label, never provider messages or URLs. */
export class NotificationsApiError extends Error {
  constructor(
    readonly status: number,
    readonly codes: number[],
    readonly operation?: string,
  ) {
    super(
      `Cloudflare Notifications request failed (HTTP ${status}` +
        (codes.length ? `, codes ${codes.join(", ")}` : "") +
        ")." +
        (operation ? ` Operation: ${operation}.` : "") +
        (status === 401 || status === 403
          ? " Check Notifications Write access to this account."
          : "") +
        (status === 422 &&
        (operation === "POST webhook destination" || operation === "PUT webhook destination")
           ? " Cloudflare could not validate the webhook destination. Ask your installation administrator to check the notification receiver and its logs before retrying."
          : ""),
    );
    this.name = "NotificationsApiError";
  }
}

/** The grant can no longer manage this account's notifications, so retrying cannot succeed. */
export function isNotificationAccessDenied(error: unknown): boolean {
  return error instanceof NotificationsApiError && (error.status === 401 || error.status === 403);
}

async function errorCodes(response: Response): Promise<number[]> {
  try {
    const envelope = object(JSON.parse(await readTextCapped(response)));
    if (!Array.isArray(envelope.errors)) return [];
    return envelope.errors
      .map((entry) => object(entry).code)
      .filter((code): code is number => Number.isSafeInteger(code))
      .slice(0, 10);
  } catch {
    return [];
  }
}

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Malformed Cloudflare Notifications response.");
  return value as Record<string, unknown>;
}
function id(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^(?:[a-f\d]{32}|[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12})$/i.test(value)
  ) {
    throw new Error("Invalid Cloudflare Notifications resource ID.");
  }
  return value;
}
function sameId(left: string, right: string): boolean {
  return left.replaceAll("-", "").toLowerCase() === right.replaceAll("-", "").toLowerCase();
}
async function requestEnvelope(
  token: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<Record<string, unknown>> {
  const init: RequestInit = {
    method,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
    headers: {
      Accept: "application/json",
      Authorization: `Bearer ${token}`,
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
  };
  if (body !== undefined) init.body = JSON.stringify(body);
  const response = await fetch(`${API}${path}`, init);
  if (method === "DELETE" && response.status === 404) {
    await response.body?.cancel();
    return { success: true };
  }
  if (!response.ok)
    throw new NotificationsApiError(
      response.status,
      await errorCodes(response),
      `${method} ${path.includes("/issues/automations") ? "Workers Issues automation" :
        path.includes("/scripts-search") ? "Worker listing" :
        path.includes("/destinations/webhooks") ? "webhook destination" : "notification policy"}`,
    );
  const envelope = object(JSON.parse(await readTextCapped(response)));
  if (envelope.success !== true) throw new Error("Cloudflare Notifications rejected the request.");
  return envelope;
}
async function request(
  token: string,
  path: string,
  method = "GET",
  body?: unknown,
): Promise<unknown> {
  const envelope = await requestEnvelope(token, path, method, body);
  if (method === "DELETE") return undefined;
  if (!("result" in envelope)) throw new Error("Cloudflare Notifications returned no result.");
  return envelope.result;
}
async function list(token: string, path: string): Promise<Record<string, unknown>[]> {
  const items: Record<string, unknown>[] = [];
  for (let page = 1; page <= 1_000; page++) {
    const envelope = await requestEnvelope(token, page === 1 ? path : `${path}?page=${page}`);
    if (!Array.isArray(envelope.result))
      throw new Error("Cloudflare Notifications returned an invalid resource list.");
    items.push(...envelope.result.map(object));
    if (items.length > 20_000)
      throw new Error("Cloudflare Notifications resource list is too large.");
    // These endpoints currently document an unpaginated array. Follow pagination if Cloudflare
    // supplies v4 result_info, and fail closed if it is incomplete or inconsistent.
    if (envelope.result_info === undefined) {
      if (page > 1) throw new Error("Cloudflare Notifications omitted pagination metadata.");
      return items;
    }
    const info = object(envelope.result_info);
    const current = info.page;
    const perPage = info.per_page;
    const totalCount = info.total_count;
    const totalPages =
      info.total_pages === undefined &&
      Number.isSafeInteger(totalCount) &&
      Number.isSafeInteger(perPage) &&
      (perPage as number) > 0
        ? Math.max(1, Math.ceil((totalCount as number) / (perPage as number)))
        : info.total_pages;
    const lastPage = totalPages === 0 && page === 1 && items.length === 0 ? 1 : totalPages;
    if (
      !Number.isSafeInteger(current) ||
      current !== page ||
      !Number.isSafeInteger(lastPage) ||
      (lastPage as number) < page ||
      (lastPage as number) > 1_000
    )
      throw new Error("Cloudflare Notifications returned invalid pagination metadata.");
    if (page === lastPage) return items;
  }
  throw new Error("Cloudflare Notifications resource list exceeded the page limit.");
}

/** Read the owned destination's current URL; only an explicit 404 means it was deleted. */
export async function getNotificationDestinationUrl(
  token: string,
  accountId: string,
  webhookId: string,
): Promise<string | null> {
  try {
    const destination = object(
      await request(
        token,
        `/accounts/${assertCloudflareAccountId(accountId)}/alerting/v3/destinations/webhooks/${id(webhookId)}`,
      ),
    );
    if (typeof destination.url !== "string")
      throw new Error("Cloudflare Notifications returned an invalid destination URL.");
    return destination.url;
  } catch (error) {
    if (error instanceof NotificationsApiError && error.status === 404) return null;
    throw error;
  }
}

/** Reconcile by the exact connection URL using the caller's durably retained creation secret.
 * Never adopt another connection's similarly named webhook.
 */
export async function provisionNotificationInstallation(
  token: string,
  accountId: string,
  webhookUrl: string,
  apiKey: string,
): Promise<NotificationInstallation> {
  const root = `/accounts/${assertCloudflareAccountId(accountId)}/alerting/v3`;
  const matches = (await list(token, `${root}/destinations/webhooks`)).filter(
    (item) => item.url === webhookUrl,
  );
  if (matches.length > 1)
    throw new Error(
      "Multiple notification destinations use this connection URL. Remove the duplicate in Cloudflare and retry.",
    );
  const body = { name: "Cloudflare OS", type: "generic", url: webhookUrl, secret: apiKey };
  const webhookId = matches[0]
    ? id(matches[0].id)
    : id(object(await request(token, `${root}/destinations/webhooks`, "POST", body)).id);
  // ANS keeps URL and secret immutable; interrupted creation must reuse the original secret.
  return { webhookId };
}

/** Recover provider-side resources after a lost creation response, then remove only this URL's resources. */
export async function removeNotificationConnection(
  token: string,
  accountId: string,
  webhookUrl: string,
  known?: NotificationInstallation,
): Promise<void> {
  const root = `/accounts/${assertCloudflareAccountId(accountId)}/alerting/v3`;
  const destinations = await list(token, `${root}/destinations/webhooks`);
  const webhooks = destinations.filter((item) => item.url === webhookUrl);
  const webhookIds = new Set(webhooks.map((item) => id(item.id)));
  // The complete list also confirms when a previous DELETE succeeded but its response was lost.
  // Cloudflare can return HTTP 500 (not 404) when deleting an already-absent destination.
  // Still remove a known destination whose URL was edited, if it remains in the account.
  if (known && destinations.some((item) => item.id === known.webhookId))
    webhookIds.add(id(known.webhookId));
  for (const webhookId of webhookIds)
    await request(token, `${root}/destinations/webhooks/${webhookId}`, "DELETE");
}

async function policyMarker(
  ownerId: string,
  alertType: string,
  settings?: CloudflareNotificationPolicySettings,
  automationHookId?: string,
): Promise<string> {
  if (!/^[a-f\d]{64}$/i.test(ownerId) || !/^[a-z][a-z0-9_]{0,99}$/.test(alertType))
    throw new Error("Invalid notification policy owner or alert type.");
  if (automationHookId) return `Cloudflare OS Workers Issues ${ownerId} ${id(automationHookId)}`;
  const identity = await notificationPolicyIdentity(alertType, settings);
  if (!identity) return `Cloudflare OS managed ${ownerId} ${alertType}`;
  return `Cloudflare OS managed v2 ${ownerId} ${identity}`;
}

function policyWebhookIds(value: unknown): string[] {
  const mechanisms = object(value);
  if (!Array.isArray(mechanisms.webhooks)) return [];
  return mechanisms.webhooks.map((entry) => id(object(entry).id));
}

function hasOnlyPolicyDestination(value: unknown, destination: string): boolean {
  const mechanisms = object(value);
  const webhooks = policyWebhookIds(value);
  return (
    webhooks.length === 1 &&
    sameId(webhooks[0]!, destination) &&
    Object.entries(mechanisms).every(
      ([key, entries]) => key === "webhooks" || (Array.isArray(entries) && entries.length === 0),
    )
  );
}

/** Delete a retired destination only after no policy references it; tolerate a lost DELETE response. */
export async function removeUnusedNotificationDestination(
  token: string,
  accountId: string,
  webhookId: string,
): Promise<boolean> {
  const root = `/accounts/${assertCloudflareAccountId(accountId)}/alerting/v3`;
  const destination = id(webhookId);
  if (
    (await list(token, `${root}/policies`)).some((policy) =>
      policyWebhookIds(policy.mechanisms).some((webhookId) => sameId(webhookId, destination)),
    )
  )
    return false;
  if (
    (await list(token, `${root}/destinations/webhooks`)).some((item) =>
      sameId(id(item.id), destination),
    )
  )
    await request(token, `${root}/destinations/webhooks/${destination}`, "DELETE");
  return true;
}

/** The marker survives an interrupted POST, so a retry can adopt only its own policy. */
export async function provisionNotificationPolicy(
  token: string,
  accountId: string,
  webhookId: string,
  alertType: string,
  ownerId: string,
  settings?: CloudflareNotificationPolicySettings,
  recovery?: { previousWebhookId: string; policyId?: string },
  automationHookId?: string,
): Promise<NotificationPolicy> {
  const root = `/accounts/${assertCloudflareAccountId(accountId)}/alerting/v3/policies`;
  const destination = id(webhookId);
  const canonical = canonicalNotificationPolicy(settings);
  const description = await policyMarker(ownerId, alertType, canonical, automationHookId);
  const policies = await list(token, root);
  const matches = policies.filter((item) => item.description === description);
  if (matches.length > 1)
    throw new Error("Multiple Cloudflare OS policies match this configuration.");
  const sameConfiguration = (item: Record<string, unknown>) =>
    item.description === description &&
    item.alert_type === alertType &&
    item.enabled === true &&
    JSON.stringify(
      canonicalNotificationPolicy({
        alertInterval: item.alert_interval as string | undefined,
        filters: item.filters as CloudflareNotificationPolicySettings["filters"],
      }),
    ) === JSON.stringify(canonical);
  const changed = () => new Error("The managed notification policy was changed in Cloudflare.");
  const knownId = recovery?.policyId ? id(recovery.policyId) : undefined;
  if (knownId && policies.some((item) => sameId(id(item.id), knownId) && item !== matches[0]))
    throw changed();
  if (automationHookId && knownId && (!matches[0] || !sameId(id(matches[0].id), knownId))) {
    throw new Error("The notification policy linked to this Workers Issues automation is missing. Disable and enable the hook to recreate it.");
  }
  if (matches[0]) {
    const existing = matches[0];
    if (!sameConfiguration(existing)) throw changed();
    const policyId = id(existing.id);
    if (!hasOnlyPolicyDestination(existing.mechanisms, destination)) {
      const empty = Object.values(object(existing.mechanisms)).every(
        (entries) => Array.isArray(entries) && entries.length === 0,
      );
      if (
        !recovery ||
        (!empty && !hasOnlyPolicyDestination(existing.mechanisms, id(recovery.previousWebhookId)))
      )
        throw changed();
      await request(token, `${root}/${policyId}`, "PUT", {
        name: typeof existing.name === "string" ? existing.name : `Cloudflare OS: ${alertType}`,
        description,
        alert_type: alertType,
        enabled: true,
        ...(canonical.alertInterval === undefined
          ? {}
          : { alert_interval: canonical.alertInterval }),
        ...(canonical.filters === undefined ? {} : { filters: canonical.filters }),
        mechanisms: { webhooks: [{ id: destination }] },
      });
      const updated = object(await request(token, `${root}/${policyId}`));
      if (
        !sameId(id(updated.id), policyId) ||
        !sameConfiguration(updated) ||
        !hasOnlyPolicyDestination(updated.mechanisms, destination)
      )
        throw changed();
    }
    return { policyId };
  }
  let policy: Record<string, unknown>;
  try {
    policy = object(
      await request(token, root, "POST", {
        name: `Cloudflare OS: ${alertType}`,
        description,
        alert_type: alertType,
        enabled: true,
        ...(canonical.alertInterval === undefined
          ? {}
          : { alert_interval: canonical.alertInterval }),
        ...(canonical.filters === undefined ? {} : { filters: canonical.filters }),
        mechanisms: { webhooks: [{ id: destination }] },
      }),
    );
  } catch (error) {
    if (error instanceof NotificationsApiError && error.status === 400)
      throw new Error(
        `${error.message} Check that ${alertType} is available to this account; ` +
          "check the supported filters and re-alert interval for this alert type.",
        { cause: error },
      );
    throw error;
  }
  return { policyId: id(policy.id) };
}

/** Remove only policies tagged for this connection and configuration, including a lost POST. */
export async function removeNotificationPolicy(
  token: string,
  accountId: string,
  ownerId: string,
  alertType: string,
  webhookId: string,
  known?: NotificationPolicy,
  settings?: CloudflareNotificationPolicySettings,
  automationHookId?: string,
): Promise<void> {
  const root = `/accounts/${assertCloudflareAccountId(accountId)}/alerting/v3/policies`;
  const canonical = canonicalNotificationPolicy(settings);
  const description = await policyMarker(ownerId, alertType, canonical, automationHookId);
  const destination = id(webhookId);
  const matches = (await list(token, root)).filter((item) => {
    if (item.description !== description || item.alert_type !== alertType) return false;
    return automationHookId
      ? hasOnlyPolicyDestination(item.mechanisms, destination) ||
        (!!known && sameId(id(item.id), known.policyId) && Object.values(object(item.mechanisms))
          .every(entries => Array.isArray(entries) && entries.length === 0))
      : policyWebhookIds(item.mechanisms).includes(destination);
  });
  const policyIds = new Set(matches.map((item) => id(item.id)));
  if (known && !automationHookId) policyIds.add(id(known.policyId));
  for (const policyId of policyIds) await request(token, `${root}/${policyId}`, "DELETE");
}

export async function searchNotificationWorkers(token: string, accountId: string, query: string, page: number) {
  if (!Number.isSafeInteger(page) || page < 1 || page > 1000 || query.length > 128)
    throw new Error("Invalid Worker search.");
  const params = new URLSearchParams({ page: String(page), per_page: "50" });
  if (query.trim()) params.set("name", query.trim());
  const response = await requestEnvelope(token,
    `/accounts/${assertCloudflareAccountId(accountId)}/workers/scripts-search?${params}`);
  if (!Array.isArray(response.result)) throw new Error("Invalid Worker list.");
  const names = response.result.map(worker => object(worker).script_name).filter(
    (name): name is string => typeof name === "string" && /^[a-zA-Z0-9_-]{1,128}$/.test(name));
  const info = response.result_info === undefined ? undefined : object(response.result_info);
  const more = typeof info?.total_count === "number" && typeof info.per_page === "number"
    ? page * info.per_page < info.total_count : response.result.length === 50;
  return { names: [...new Set(names)], nextPage: more && page < 1000 ? page + 1 : null };
}

const issueAutomationRoot = (accountId: string) =>
  `/accounts/${assertCloudflareAccountId(accountId)}/workers/observability/issues/automations`;

function issueAutomationName(hookId: string) {
  return `Cloudflare OS · ${id(hookId)}`;
}

async function findIssueAutomation(token: string, accountId: string, hookId: string, config: WorkerIssueAutomation) {
  const result = object(await request(token, `${issueAutomationRoot(accountId)}?${new URLSearchParams({ service: config.workerName })}`));
  if (!Array.isArray(result.automations)) throw new Error("Invalid Workers Issues automation list.");
  const matches = result.automations.map(object).filter(rule => rule.name === issueAutomationName(hookId));
  if (matches.length > 1) throw new Error("Multiple Workers Issues automations match this hook.");
  return matches[0];
}

function checkIssueAutomation(rule: Record<string, unknown>, policyId: string, config: WorkerIssueAutomation): string {
  if (rule.scope !== "service" || rule.serviceType !== "workers" || rule.service !== config.workerName ||
      typeof rule.ansPolicyId !== "string" || !sameId(rule.ansPolicyId, policyId) ||
      (config.trigger === "occurrences"
        ? rule.triggerType !== "occurrence_threshold" || rule.threshold !== config.value
        : rule.triggerType !== "recurrence_after_inactivity" || rule.inactivitySeconds !== config.value * 3600)) {
    throw new Error("The Workers Issues automation was changed in Cloudflare.");
  }
  return id(rule.id);
}

/** Recover a lost POST by the per-hook name and check its destination and trigger before adopting. */
export async function provisionIssueAutomation(token: string, accountId: string, hookId: string,
                                              policyId: string, config: WorkerIssueAutomation): Promise<void> {
  const rule = await findIssueAutomation(token, accountId, hookId, config) ??
    object(object(await request(token, issueAutomationRoot(accountId), "POST", {
      name: issueAutomationName(hookId), policyId: id(policyId), service: config.workerName, enabled: true,
      ...(config.trigger === "occurrences"
        ? { afterOccurrences: config.value } : { afterInactivitySeconds: config.value * 3600 }),
    })).automation);
  checkIssueAutomation(rule, policyId, config);
  if (rule.enabled !== true) throw new Error("The Workers Issues automation is disabled in Cloudflare.");
}

export async function removeIssueAutomation(token: string, accountId: string, hookId: string,
                                           policyId: string, config: WorkerIssueAutomation): Promise<void> {
  const rule = await findIssueAutomation(token, accountId, hookId, config);
  if (!rule) return;
  await request(token, `${issueAutomationRoot(accountId)}/${checkIssueAutomation(rule, policyId, config)}`, "DELETE");
}
