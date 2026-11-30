import { env } from "cloudflare:workers";
import {
  abortAllDurableObjects,
  runDurableObjectAlarm as runScheduledAlarm,
  runInDurableObject,
  SELF,
} from "cloudflare:test";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { HookDeliveryQueue } from "@gadgets/gatekeeper-kit/hook-delivery-queue";
import type { CloudflareNotificationReceiver } from "../../src/notifications.js";
import { hashWebhookApiKey, notificationReceiverName, parseNotificationWebhook } from "../../src/notifications-webhook.js";
import type { CloudflareNotificationPolicySettings } from "../../src/types.js";
import type { NotificationTestHooks } from "../worker.js";
import { WORKER_ISSUE_AUTOMATION_SCOPES, type WorkerIssueAutomation } from "../../src/resources.js";
const accountId = "a".repeat(32);
const userObjectId = env.USER_ACCOUNT.idFromName("notification-test-account").toString();
const secret = "c".repeat(64);
const payload = JSON.stringify({
  account_id: accountId,
  alert_type: "test_alert",
  policy_id: "b".repeat(32),
  alert_event: "ALERT_STATE_EVENT_START",
  ts: 1234567890,
  data: { evidence: "test" },
});

// The runtime helper fires a future alarm immediately; advance the policy deadline with it.
async function runDurableObjectAlarm(stub: Parameters<typeof runScheduledAlarm>[0]) {
  await runInDurableObject(stub, (_instance, state) => {
    if (state.storage.kv.get("policyCleanupAt") !== undefined)
      state.storage.kv.put("policyCleanupAt", Date.now() - 1);
  });
  return runScheduledAlarm(stub);
}

beforeEach(async () => {
  await setGadgetBehavior();
  mockProvider();
});
afterEach(() => vi.unstubAllGlobals());
function mockProvider(
  handler: (url: string, init: RequestInit) => Promise<Response> = async () => {
    throw new Error("Unexpected provider request");
  },
) {
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "GET" && /\/destinations\/webhooks\/[a-f\d]{32}$/.test(url))
      return Response.json({
        success: true,
        result: {
          id: "d".repeat(32),
          url: `https://hooks.example/notifications/webhooks/${userObjectId}/${accountId}`,
        },
      });
    return handler(url, init);
  });
  vi.stubGlobal("fetch", fetch);
  return fetch;
}
async function setCredentials(scopes = ["notifications.write"]) {
  const account = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userObjectId));
  await runInDurableObject(account, (_instance, state) => {
    state.storage.kv.put("refreshToken", "test-refresh");
    state.storage.kv.put("accessToken", { token: "test-access", expires: Date.now() + 86400_000 });
    state.storage.kv.put("grantedScopes", scopes);
  });
}
async function setup(
  name: string,
  alertType = "test_alert",
  hookId = "hook-1",
  seedPolicy = true,
  createPolicy = true,
  policy?: CloudflareNotificationPolicySettings,
  issueAutomation?: WorkerIssueAutomation,
) {
  await setCredentials(issueAutomation ? WORKER_ISSUE_AUTOMATION_SCOPES : undefined);
  const stub = env.NOTIFICATION_RECEIVER.getByName(name);
  const authHash = await hashWebhookApiKey(secret);
  await runInDurableObject(stub, async (instance, state) => {
    state.storage.kv.put("installation", {
      accountId,
      userObjectId,
      authHash,
      webhookId: "d".repeat(32),
    });
    state.storage.kv.put("setupComplete", true);
    state.storage.kv.put(
      "webhookUrl",
      `https://hooks.example/notifications/webhooks/${userObjectId}/${accountId}`,
    );
    state.storage.kv.put("owner", { accountId, userObjectId });
    if (seedPolicy)
      state.storage.kv.put(`policy:${alertType}`, { alertType, policyId: "b".repeat(32) });
    const exports = state.exports as unknown as {
      NotificationTestHooks(options: object): Fetcher<NotificationTestHooks>;
    };
    // The narrow test initiator implements exactly the two methods the production receiver uses.
    await instance.enable(
      { accountId, userObjectId, hookId, alertType, createPolicy, policy, issueAutomation },
      exports.NotificationTestHooks({ props: { hookId } }) as unknown as Parameters<
        typeof instance.enable
      >[1],
    );
  });
  return stub;
}
async function sendAlert(stub: Awaited<ReturnType<typeof setup>>, body = payload) {
  const status = await stub.receiveWebhook(secret, "application/json", body);
  await stub.deliverPending();
  return status;
}
async function retryPending(stub: Awaited<ReturnType<typeof setup>>) {
  await runInDurableObject<CloudflareNotificationReceiver, void>(stub, async (instance, state) => {
    const time = Math.max(Date.now(), await state.storage.getAlarm() ?? 0);
    const now = vi.spyOn(Date, "now").mockReturnValue(time);
    try {
      await instance.deliverPending();
    } finally {
      now.mockRestore();
    }
  });
}
async function enableAdditionalHook(name: string, hookId = "hook-2") {
  const stub = env.NOTIFICATION_RECEIVER.getByName(name);
  await runInDurableObject(stub, async (instance, state) => {
    const exports = state.exports as unknown as {
      NotificationTestHooks(options: object): Fetcher<NotificationTestHooks>;
    };
    await instance.enable(
      { accountId, userObjectId, hookId, alertType: "test_alert", createPolicy: false },
      exports.NotificationTestHooks({ props: { hookId } }) as unknown as Parameters<
        typeof instance.enable
      >[1],
    );
  });
}
async function expectDisableFailure(stub: Awaited<ReturnType<typeof setup>>, message: string) {
  const error = await stub.disable("hook-1", "test_alert").then(
    () => undefined,
    (caught: Error) => caught,
  );
  expect(error?.message).toContain(message);
}

// Reset the test Gadget's recorded calls and choose how it behaves on the next delivery.
function setGadgetBehavior({ rejectCallback = false, denyObservation = false } = {}) {
  return env.NOTIFICATION_TEST_HOOKS.reset(rejectCallback, denyObservation);
}

async function receivedAlerts() {
  return (await env.NOTIFICATION_TEST_HOOKS.read())
    .filter((event) => event.startsWith("callback:"))
    .map((event) => JSON.parse(event.slice("callback:".length)));
}

it("tests the destination, receives matching alerts once, and ignores other alert types", async () => {
  const stub = await setup("subscribe");
  expect(
    await stub.receiveWebhook(
      secret,
      "application/json",
      JSON.stringify({
        text: "Hello World! This is a test message sent from https://cloudflare.com. If you can see this, your webhook is configured properly.",
      }),
    ),
  ).toBe(204);
  expect((await stub.getStatus()).lastTestAt).toBeDefined();
  expect(await receivedAlerts()).toEqual([]);

  const unrelated = JSON.stringify({ ...JSON.parse(payload), alert_type: "other_alert" });
  await sendAlert(stub, unrelated);
  await Promise.all([sendAlert(stub), sendAlert(stub)]);
  const alerts = await receivedAlerts();
  expect(alerts).toEqual([
    expect.objectContaining({
      accountId,
      alertType: "test_alert",
      timestamp: "2009-02-13T23:31:30.000Z",
      data: { evidence: "test" },
    }),
  ]);
  expect(await env.NOTIFICATION_TEST_HOOKS.read()).toEqual([
    "authorize",
    `callback:${JSON.stringify(alerts[0])}`,
  ]);
  expect(await env.NOTIFICATION_TEST_HOOKS.readObservations()).toEqual([
    expect.objectContaining({
      title: "Cloudflare notification: test_alert",
      subresources: [`notifications/account/${accountId}/connection/${userObjectId}`],
      description: expect.stringContaining(
        `policy ID: ${"b".repeat(32)}; event state: ALERT_STATE_EVENT_START`,
      ),
    }),
  ]);
  const [observation] = await env.NOTIFICATION_TEST_HOOKS.readObservations();
  expect(observation!.description).toContain(`account ${accountId}`);
  // Not restricted: a restricted workspace refuses pushes, and the Worker-issue fixer must push
  // its fix branch. What reaches a repository is guarded instead -- see the contributor binding.
  expect(observation!.containsRestrictedData).toBeUndefined();

  await sendAlert(stub);
  expect(await receivedAlerts()).toEqual(alerts);
});

it("reports private status and denies observers of this account and connection", async () => {
  const test = env.TEST_HOOKS.getByName("notification-private-observation");
  const props = { accountId, userObjectId };
  await test.readNotificationStatus(props);
  const [status] = await env.NOTIFICATION_TEST_HOOKS.readObservations();
  expect(status?.subresources).toEqual([`notifications/account/${accountId}/connection/${userObjectId}`]);
  expect(await test.verifyNotificationObserverAccess(props, status!.subresources!)).toEqual({
    allowedObserverIds: [],
  });
  const otherId = env.USER_ACCOUNT.idFromName("other-notification-connection").toString();
  for (const id of [
    `notifications/account/${"f".repeat(32)}/connection/${userObjectId}`,
    `notifications/account/${accountId}/connection/${otherId}`,
  ]) {
    expect(await test.verifyNotificationObserverAccess(props, [id])).toContain(
      "does not belong to this Cloudflare Notifications binding",
    );
  }
});

it("provisions a Worker Issues rule and delivers only its policy's single-Worker alerts", async () => {
  const hookId = "e".repeat(32);
  const policyId = "b".repeat(32);
  const ruleId = "f".repeat(32);
  const alertType = "workers_observability_real_time_issue";
  const workerName = "example-worker";
  let providerPolicy: Record<string, unknown> | undefined;
  let providerRule: Record<string, unknown> | undefined;
  const writes: string[] = [];
  const result = (value: unknown) => Response.json({ success: true, result: value });
  mockProvider(async (url, init) => {
    const path = new URL(url).pathname;
    const body = typeof init.body === "string" ? JSON.parse(init.body) : undefined;
    if (path.endsWith("/scripts-search")) return result([{ script_name: workerName }]);
    if (path.endsWith("/policies")) {
      if (init.method === "GET") return result(providerPolicy ? [providerPolicy] : []);
      writes.push("create policy");
      providerPolicy = { ...body, id: policyId };
      return result(providerPolicy);
    }
    if (path.endsWith("/issues/automations")) {
      if (init.method === "GET") return result({ automations: providerRule ? [providerRule] : [] });
      expect(body).toMatchObject({ policyId, service: workerName, enabled: true, afterInactivitySeconds: 7200 });
      expect(body).not.toHaveProperty("afterOccurrences");
      writes.push("create rule");
      providerRule = { ...body, id: ruleId, ansPolicyId: policyId, scope: "service", serviceType: "workers",
        triggerType: "recurrence_after_inactivity", inactivitySeconds: 7200 };
      return result({ automation: providerRule });
    }
    if (path.endsWith(`/automations/${ruleId}`) && init.method === "DELETE") {
      writes.push("delete rule");
      providerRule = undefined;
      return result(null);
    }
    if (path.endsWith(`/policies/${policyId}`) && init.method === "DELETE") {
      writes.push("delete policy");
      providerPolicy = undefined;
      return result(null);
    }
    throw new Error(`Unexpected request: ${init.method} ${path}`);
  });
  const stub = await setup("worker-issue-automation", alertType, hookId, false, true, undefined,
    { workerName, trigger: "recurrence", value: 2 });
  const message = (id: string, ...workers: string[]) => JSON.stringify({
    account_id: accountId, alert_type: alertType, policy_id: id,
    data: { issue: { services: workers.map(name => ({ name })) } },
  });
  await sendAlert(stub, message(policyId, "other-worker"));
  await sendAlert(stub, message(policyId, workerName, "other-worker"));
  await sendAlert(stub, message("c".repeat(32), workerName));
  expect(await receivedAlerts()).toEqual([]);
  expect(await sendAlert(stub, message(policyId, workerName))).toBe(204);
  expect(await receivedAlerts()).toHaveLength(1);
  await stub.disable(hookId, alertType);
  expect(writes).toEqual(["create policy", "create rule", "delete rule", "delete policy"]);
});

it("retries policy-only alerts because routing requires an alert type", async () => {
  const stub = await setup("optional-fields", "test_alert", "hook-1", false, false);
  expect(
    await sendAlert(stub, JSON.stringify({ policy_id: "b".repeat(32), ts: 1234567890, data: {} })),
  ).toBe(500);
  expect(await receivedAlerts()).toEqual([]);
});

it("routes by alert type regardless of policy ID formatting", async () => {
  const stub = await setup("dashed-policy-id");
  // The API returns policy IDs without dashes; deliveries carry them dashed.
  const dashed = "BBBBBBBB-bbbb-bbbb-bbbb-bbbbbbbbbbbb";
  const body = JSON.stringify({ ...JSON.parse(payload), policy_id: dashed });

  const status = await sendAlert(stub, body);

  expect(status).toBe(204);
  expect(await receivedAlerts()).toEqual([expect.objectContaining({ policyId: dashed })]);
});

it("isolates legacy managed hooks from another policy with the same alert type", async () => {
  const stub = await setup("foreign-policy");
  const body = JSON.stringify({ ...JSON.parse(payload), policy_id: "e".repeat(32) });

  const status = await sendAlert(stub, body);

  expect(status).toBe(204);
  expect(await receivedAlerts()).toEqual([]);
});

it("delivers Real-Time Issues sent through the destination's policy", async () => {
  const alertType = "workers_observability_real_time_issue";
  const stub = await setup("workers-issues-policy", alertType);
  const body = JSON.stringify({
    ...JSON.parse(payload),
    alert_type: alertType,
    policy_id: "b".repeat(32),
  });

  expect(await sendAlert(stub, body)).toBe(204);
  expect(await receivedAlerts()).toEqual([
    expect.objectContaining({ alertType, policyId: "b".repeat(32) }),
  ]);
});

it("retries an alert with neither policy ID nor alert type instead of acknowledging its loss", async () => {
  const stub = await setup("unroutable-alert");
  const body = JSON.stringify({ ts: 1234567890, data: { signal: "degraded" } });
  expect(await sendAlert(stub, body)).toBe(500);
  expect(await receivedAlerts()).toEqual([]);
  expect((await stub.getStatus()).lastReceivedAt).toBeUndefined();
});

it("rejects unauthenticated or invalid deliveries without invoking the Gadget", async () => {
  const stub = await setup("invalid-delivery");
  for (const [key, type, body, status] of [
    ["", "application/json", payload, 401],
    [secret, "text/plain", payload, 415],
    [secret, "application/json", "{", 400],
    [secret, "application/json", " ".repeat(512 * 1024 + 1), 413],
  ] as const) {
    expect(await stub.receiveWebhook(key, type, body)).toBe(status);
  }
  expect(await receivedAlerts()).toEqual([]);
});

it("rejects unknown credentials without persisting receiver storage", async () => {
  const name = notificationReceiverName(userObjectId, accountId);
  const stub = await setup(name);
  const url = `http://localhost/notifications/webhooks/${userObjectId}/${accountId}`;
  const send = (key: string, body: string) =>
    SELF.fetch(url, {
      method: "POST",
      headers: { "cf-webhook-auth": key, "content-type": "application/json" },
      body,
    });

  expect((await send("wrong", "not json")).status).toBe(401);
  expect((await send("e".repeat(64), " ".repeat(512 * 1024 + 1))).status).toBe(401);
  expect(
    (
      await SELF.fetch(url.replace(userObjectId, "f".repeat(64)), {
        method: "POST",
        headers: { "cf-webhook-auth": secret, "content-type": "application/json" },
        body: "not json",
      })
    ).status,
  ).toBe(401);
  expect((await send(secret, payload)).status).toBe(204);
  await stub.deliverPending();
  expect(await receivedAlerts()).toHaveLength(1);
  const unknown = env.NOTIFICATION_RECEIVER.getByName(
    notificationReceiverName("f".repeat(64), accountId),
  );
  expect(
    await runInDurableObject(unknown, (_instance, state) =>
      state.storage.sql
        .exec(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'notification_receipts'",
        )
        .toArray(),
    ),
  ).toEqual([]);
  expect(
    await runInDurableObject(unknown, (_instance, state) => [...state.storage.kv.list()]),
  ).toEqual([]);
  expect((await stub.getStatus()).installed).toBe(true);
});

it("accepts durably and retries authorization and callback failures without ANS redelivery", async () => {
  const stub = await setup("recover");
  await setGadgetBehavior({ denyObservation: true });
  expect(await sendAlert(stub)).toBe(204);
  expect(await env.NOTIFICATION_TEST_HOOKS.read()).toEqual(["authorize"]);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 1, retryingDeliveries: 1 });
  await setGadgetBehavior({ rejectCallback: true });
  await retryPending(stub);
  const attempted = await receivedAlerts();
  expect(attempted).toHaveLength(1);
  await setGadgetBehavior();
  await retryPending(stub);
  expect(await receivedAlerts()).toEqual(attempted);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 0, retryingDeliveries: 0 });
});

it("does not retrigger a successful subscriber when ANS retries a partial failure", async () => {
  const stub = await setup("two-subscribers");
  await setup("two-subscribers", "test_alert", "hook-2");
  await env.NOTIFICATION_TEST_HOOKS.reset(true, false, "hook-2");
  expect(await sendAlert(stub)).toBe(204);
  expect((await receivedAlerts()).map((alert) => alert.subscriber).toSorted()).toEqual([
    "hook-1",
    "hook-2",
  ]);
  await setGadgetBehavior();
  await retryPending(stub);
  expect((await receivedAlerts()).map((alert) => alert.subscriber)).toEqual(["hook-2"]);
  await setGadgetBehavior();
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toEqual([]);
});

it("stops handing off after a hook is disabled or the connection is disconnected", async () => {
  const stub = await setup("disconnect");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ success: true, result: [] })),
  );
  await stub.disable("hook-1", "test_alert");
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toEqual([]);
  await stub.suspend();
  expect(await sendAlert(stub)).toBe(410);
  expect((await stub.getStatus()).suspended).toBe(true);
});

it("creates one policy for two hooks and removes it after the last hook is disabled", async () => {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  let policyExists = false;
  mockProvider(async (input: string, init: RequestInit) => {
    const method = init.method ?? "GET";
    calls.push({
      url: input,
      method,
      body: init.body ? JSON.parse(init.body as string) : undefined,
    });
    if (method === "POST") {
      policyExists = true;
      return Response.json({ success: true, result: { id: "b".repeat(32) } });
    }
    if (method === "DELETE") {
      policyExists = false;
      return Response.json({ success: true, result: {} });
    }
    return Response.json({
      success: true,
      result: policyExists
        ? [
            {
              id: "b".repeat(32),
              description: `Cloudflare OS managed ${userObjectId} test_alert`,
              alert_type: "test_alert",
              mechanisms: { webhooks: [{ id: "d".repeat(32) }] },
            },
          ]
        : [],
    });
  });
  const stub = await setup("managed-policy", "test_alert", "hook-1", false);
  await setup("managed-policy", "test_alert", "hook-2", false);
  expect(calls.filter((call) => call.method === "POST")).toHaveLength(1);
  expect(calls.find((call) => call.method === "POST")?.body).toMatchObject({
    alert_type: "test_alert",
    enabled: true,
    mechanisms: { webhooks: [{ id: "d".repeat(32) }] },
  });
  expect((await stub.getStatus()).policies).toEqual([
    { alertType: "test_alert", policyId: "b".repeat(32) },
  ]);
  await stub.disable("hook-1", "test_alert");
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(0);
  await stub.disable("hook-2", "test_alert");
  expect(calls.filter((call) => call.method === "DELETE")).toHaveLength(1);
  expect((await stub.getStatus()).policies).toEqual([]);
  expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
});

it.each(["unavailable", "lost response"])(
  "retries last-subscriber cleanup after restart when DELETE has %s",
  async (failure) => {
    const name = `cleanup-${failure}`;
    const stub = await setup(name);
    let deletes = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (_url: string, init: RequestInit) => {
        if (init.method !== "DELETE") return Response.json({ success: true, result: [] });
        deletes++;
        if (deletes === 1) {
          if (failure === "lost response") throw new Error("Lost DELETE response");
          return new Response("{}", { status: 503 });
        }
        // A lost response may mean that ANS already deleted the policy.
        return failure === "lost response"
          ? new Response("{}", { status: 404 })
          : Response.json({ success: true });
      }),
    );
    await expectDisableFailure(
      stub,
      failure === "lost response" ? "Lost DELETE response" : "HTTP 503",
    );
    expect((await stub.getStatus()).subscribers).toBe(0);
    expect(await sendAlert(stub)).toBe(204);
    expect(await receivedAlerts()).toEqual([]);
    expect(
      await runInDurableObject(stub, async (_instance, state) => ({
        pending: state.storage.kv.get("policy:test_alert"),
        alarm: await state.storage.getAlarm(),
      })),
    ).toMatchObject({
      pending: { needsReconcile: true },
      alarm: expect.any(Number),
    });

    await abortAllDurableObjects();
    const restarted = env.NOTIFICATION_RECEIVER.getByName(name);
    expect(await runDurableObjectAlarm(restarted)).toBe(true);
    expect(deletes).toBe(2);
    expect((await restarted.getStatus()).policies).toEqual([]);
    expect(
      await runInDurableObject(restarted, (_instance, state) => state.storage.getAlarm()),
    ).toBeNull();
  },
);

it("keeps retrying with capped backoff and clears the retry state after recovery", async () => {
  const stub = await setup("cleanup-backoff");
  let available = false;
  vi.stubGlobal(
    "fetch",
    vi.fn(async () =>
      available
        ? Response.json({ success: true, result: [] })
        : new Response("{}", { status: 503 }),
    ),
  );
  await expectDisableFailure(stub, "HTTP 503");
  for (const delay of [120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000]) {
    const before = Date.now();
    expect(await runDurableObjectAlarm(stub)).toBe(true);
    const pending = await runInDurableObject(stub, async (_instance, state) => ({
      delay: state.storage.kv.get("policyCleanupRetryDelay"),
      alarm: await state.storage.getAlarm(),
    }));
    expect(pending.delay).toBe(delay);
    expect(pending.alarm).toBeGreaterThanOrEqual(before + delay);
    expect((await stub.getStatus()).policies).toHaveLength(1);
  }
  available = true;
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect((await stub.getStatus()).policies).toEqual([]);
  expect(
    await runInDurableObject(stub, async (_instance, state) => ({
      delay: state.storage.kv.get("policyCleanupRetryDelay"),
      alarm: await state.storage.getAlarm(),
    })),
  ).toEqual({ delay: undefined, alarm: null });
});

it("does not delete a policy needed by a subscriber enabled before the cleanup retry", async () => {
  const name = "cleanup-reenabled";
  const stub = await setup(name);
  const fetch = mockProvider(async (_url: string, init: RequestInit) => {
    if (init.method === "DELETE") throw new Error("Lost DELETE response");
    if (init.method === "POST")
      return Response.json({ success: true, result: { id: "e".repeat(32) } });
    return Response.json({ success: true, result: [] });
  });
  await expectDisableFailure(stub, "Lost DELETE response");
  await setup(name, "test_alert", "hook-2", false);
  expect((await stub.getStatus()).policies).toEqual([
    { alertType: "test_alert", policyId: "e".repeat(32) },
  ]);
  expect(await runDurableObjectAlarm(stub)).toBe(false);
  fetch.mockClear();
  // A stale, already-dispatched alarm must also recheck the current subscribers.
  await runInDurableObject(stub, (instance) => instance.alarm());
  expect(fetch).not.toHaveBeenCalled();
  expect((await stub.getStatus()).subscribers).toBe(1);
});

it("continues cleaning other unused policies when one policy's retry fails", async () => {
  const stub = await setup("cleanup-independent");
  await runInDurableObject(stub, (_instance, state) =>
    state.storage.kv.put("policy:orphan_alert", {
      alertType: "orphan_alert",
      policyId: "e".repeat(32),
    }),
  );
  const deleted: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      if (init.method === "DELETE") {
        if (url.endsWith("b".repeat(32))) return new Response("{}", { status: 503 });
        deleted.push(url);
      }
      return Response.json({ success: true, result: [] });
    }),
  );
  await expectDisableFailure(stub, "HTTP 503");
  expect(await runDurableObjectAlarm(stub)).toBe(true);
  expect(deleted).toEqual([expect.stringContaining(`/policies/${"e".repeat(32)}`)]);
  expect((await stub.getStatus()).policies).toEqual([
    { alertType: "test_alert", policyId: "b".repeat(32) },
  ]);
  expect(
    await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
  ).not.toBeNull();
  await stub.revokeWithToken(null);
});

it("cancels pending cleanup on disconnect and ignores a stale alarm", async () => {
  const stub = await setup("cleanup-disconnect");
  const fetch = vi.fn(async () => new Response("{}", { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await expectDisableFailure(stub, "HTTP 503");
  expect(
    await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm()),
  ).not.toBeNull();
  await stub.revokeWithToken(null);
  expect(await runDurableObjectAlarm(stub)).toBe(false);
  fetch.mockClear();
  await runInDurableObject(stub, (instance) => instance.alarm());
  expect(fetch).not.toHaveBeenCalled();
  expect(await stub.getStatus()).toMatchObject({ suspended: true, installed: false, policies: [] });
});

it("does not restore pending work when a disabled hook finishes a late callback", async () => {
  const stub = await setup("disable-race");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ success: true, result: [] })),
  );
  await env.NOTIFICATION_TEST_HOOKS.blockCallback();
  const delivery = sendAlert(stub);
  await env.NOTIFICATION_TEST_HOOKS.waitUntilCallbackBlocked();
  const disabled = Promise.resolve(stub.disable("hook-1", "test_alert"));
  await expect
    .poll(() =>
      runInDurableObject(
        stub,
        (_instance, state) => state.storage.kv.get("hook:hook-1") === undefined,
      ),
    )
    .toBe(true);
  await env.NOTIFICATION_TEST_HOOKS.releaseCallback();
  expect(await delivery).toBe(204);
  await disabled;
  expect(await stub.getStatus()).toMatchObject({ subscribers: 0, pendingDeliveries: 0 });
});

it("rejects delivery when notification credentials are removed", async () => {
  const stub = await setup("expired");
  const account = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userObjectId));
  await runInDurableObject(account, (_instance, state) =>
    state.storage.kv.put("grantedScopes", []),
  );
  expect(await sendAlert(stub)).toBe(503);
  expect(await stub.getStatus()).toMatchObject({ credentials: "reconnect_required" });
  expect(await receivedAlerts()).toEqual([]);
});

it("does not report interrupted setup as complete", async () => {
  const stub = await setup("incomplete-setup");
  await runInDurableObject(stub, (_instance, state) => state.storage.kv.delete("setupComplete"));
  expect(await stub.getStatus()).toMatchObject({ installed: false, webhookId: "d".repeat(32) });
});

it("completes disconnect locally when the grant can no longer manage the account", async () => {
  for (const [label, token] of [
    ["denied", "test-access"],
    ["expired", null],
  ] as const) {
    const name = `revoke-${label}`;
    const stub = await setup(name);
    const fetch = mockProvider(async () => new Response("{}", { status: 403 }));
    await stub.revokeWithToken(token);
    if (token === null) expect(fetch).not.toHaveBeenCalled();
    expect(await stub.getStatus()).toMatchObject({
      suspended: true,
      installed: false,
      subscribers: 0,
    });
    expect(await sendAlert(stub)).toBe(410);
  }
});

it("keeps state for retry when disconnect cleanup fails transiently", async () => {
  const name = "revoke-transient";
  const stub = await setup(name);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 503 })),
  );
  const error = await stub.revokeWithToken("test-access").then(
    () => undefined,
    (caught: Error) => caught,
  );
  expect(error?.message).toContain("HTTP 503");
  expect(await stub.getStatus()).toMatchObject({
    suspended: true,
    policies: [{ alertType: "test_alert", policyId: "b".repeat(32) }],
  });
});

it("retries an orphaned policy's removal when another hook is enabled", async () => {
  const name = "orphaned-policy";
  const orphanId = "e".repeat(32);
  await runInDurableObject(env.NOTIFICATION_RECEIVER.getByName(name), (_instance, state) =>
    state.storage.kv.put("policy:orphan_alert", { alertType: "orphan_alert", policyId: orphanId }),
  );
  const deleted: string[] = [];
  mockProvider(async (input: string, init: RequestInit) => {
    if (init.method === "DELETE") deleted.push(input);
    return Response.json({ success: true, result: [] });
  });
  const stub = await setup(name);
  expect(deleted).toEqual([expect.stringMatching(new RegExp(`/policies/${orphanId}$`))]);
  expect((await stub.getStatus()).policies).toEqual([
    { alertType: "test_alert", policyId: "b".repeat(32) },
  ]);
});

it("uses an existing destination without creating a policy and routes its alerts", async () => {
  const fetch = mockProvider();
  const stub = await setup("external-policy", "test_alert", "hook-1", false, false);
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(fetch.mock.calls[0]![1].method).toBe("GET");
  expect((await stub.getStatus()).policies).toEqual([]);
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toHaveLength(1);
  await stub.disable("hook-1", "test_alert");
  expect(fetch).toHaveBeenCalledTimes(1);
});

it.each([false, true])(
  "retries initial provisioning with the original secret after restart (created before failure: %s)",
  async (createdBeforeFailure) => {
    await setCredentials();
    const name = notificationReceiverName(userObjectId, accountId);
    let stub = env.NOTIFICATION_RECEIVER.getByName(name);
    // The HTTP path requires this canonical receiver name, also used in other tests.
    await runInDurableObject(stub, (_instance, state) => state.storage.deleteAll());
    let created: { id: string; url: string; secret: string } | undefined;
    const attemptedSecrets: string[] = [];
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "GET")
        return Response.json({ success: true, result: created ? [created] : [] });
      if (init.method !== "POST") throw new Error("Unexpected provider request");
      const body = JSON.parse(init.body as string);
      attemptedSecrets.push(body.secret);
      const send = (bodyText: string) => SELF.fetch(`http://localhost${new URL(body.url).pathname}`, {
        method: "POST",
        headers: { "cf-webhook-auth": body.secret, "content-type": "application/json" },
        body: bodyText,
      });
      const probe = {
        name: "Cloudflare OS",
        ts: 1795801069,
        policy_name: "",
        text: "Hello World! This is a test message sent from https://cloudflare.com. If you can see this, your webhook is configured properly.",
      };
      expect((await send(JSON.stringify(probe))).status).toBe(204);
      expect((await send(JSON.stringify({ ...probe, alert_type: "test_alert", data: { signal: "degraded" } }))).status).toBe(500);
      expect(await receivedAlerts()).toEqual([]);
      if (attemptedSecrets.length === 1 && !createdBeforeFailure)
        throw new Error("Creation request failed");
      created = { ...body, id: "d".repeat(32) };
      if (attemptedSecrets.length === 1) throw new Error("Lost destination creation response");
      return Response.json({ success: true, result: { id: "d".repeat(32) } });
    });
    vi.stubGlobal("fetch", fetch);

    await expect(enableAdditionalHook(name)).rejects.toThrow(
      createdBeforeFailure ? "Lost destination creation response" : "Creation request failed",
    );
    expect(await stub.getStatus()).toMatchObject({ installed: false, subscribers: 0 });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.kv.get("pendingApiKey")),
    ).toBe(attemptedSecrets[0]);

    await abortAllDurableObjects();
    stub = env.NOTIFICATION_RECEIVER.getByName(name);
    await enableAdditionalHook(name);

    expect(attemptedSecrets).toEqual(Array(createdBeforeFailure ? 1 : 2).fill(created!.secret));
    expect(await stub.getStatus()).toMatchObject({ installed: true, subscribers: 1 });
    expect(
      await runInDurableObject(stub, (_instance, state) => state.storage.kv.get("pendingApiKey")),
    ).toBeUndefined();
    expect(await stub.receiveWebhook(created!.secret, "application/json", payload)).toBe(204);
    await stub.deliverPending();
    expect(await receivedAlerts()).toEqual([expect.objectContaining({ subscriber: "hook-2" })]);
  },
);

it("discards the pending creation secret on disconnect even if provider cleanup fails", async () => {
  await setCredentials();
  const name = "disconnect-pending-creation";
  const stub = env.NOTIFICATION_RECEIVER.getByName(name);
  mockProvider(async (_url, init) => {
    if (init.method === "GET") return Response.json({ success: true, result: [] });
    throw new Error("Lost destination creation response");
  });
  await expect(enableAdditionalHook(name)).rejects.toThrow("Lost destination creation response");
  expect(
    await runInDurableObject(stub, (_instance, state) => state.storage.kv.get("pendingApiKey")),
  ).toEqual(expect.any(String));

  mockProvider(async () => new Response(null, { status: 503 }));
  const error = await stub.revokeWithToken("test-access").then(
    () => undefined,
    (caught: Error) => caught,
  );
  expect(error?.message).toContain("HTTP 503");
  expect((await stub.getStatus()).suspended).toBe(true);
  expect(
    await runInDurableObject(stub, (_instance, state) => state.storage.kv.get("pendingApiKey")),
  ).toBeUndefined();
});

it.each([false, true])(
  "recreates a deleted destination without losing existing subscribers (lost response: %s)",
  async (loseResponse) => {
    const name = `deleted-destination-${loseResponse}`;
    let stub = await setup(name, "test_alert", "hook-1", false, false);
    const replacementId = "e".repeat(32);
    let created: { id: string; url: string; secret: string } | undefined;
    let posts = 0;
    const fetch = vi.fn(async (url: string, init: RequestInit) => {
      if (url.endsWith(`/webhooks/${"d".repeat(32)}`)) return new Response(null, { status: 404 });
      if (init.method === "GET")
        return Response.json({
          success: true,
          result: url.endsWith(`/webhooks/${replacementId}`) ? created : created ? [created] : [],
        });
      if (init.method === "POST") {
        posts++;
        created = { ...JSON.parse(init.body as string), id: replacementId };
        if (loseResponse) throw new Error("Lost destination creation response");
      } else throw new Error("Unexpected provider request");
      return Response.json({ success: true, result: { id: replacementId } });
    });
    vi.stubGlobal("fetch", fetch);
    if (loseResponse) {
      await expect(enableAdditionalHook(name)).rejects.toThrow(
        "Lost destination creation response",
      );
      expect(await stub.getStatus()).toMatchObject({ installed: false, subscribers: 1 });
      await abortAllDurableObjects();
      stub = env.NOTIFICATION_RECEIVER.getByName(name);
    }
    await enableAdditionalHook(name);
    expect(posts).toBe(1);
    expect(await stub.getStatus()).toMatchObject({
      installed: true,
      webhookId: replacementId,
      subscribers: 2,
      policies: [],
    });
    expect(await sendAlert(stub)).toBe(401);
    expect(await stub.receiveWebhook(created!.secret, "application/json", payload)).toBe(204);
    await stub.deliverPending();
    expect((await receivedAlerts()).map((alert) => alert.subscriber).toSorted()).toEqual([
      "hook-1",
      "hook-2",
    ]);
    expect(fetch.mock.calls.every(([url]) => !url.includes("/policies"))).toBe(true);
  },
);

it("reuses known destination IDs when Cloudflare masks webhook paths", async () => {
  const name = "masked-destination";
  const stub = await setup(name, "test_alert", "hook-1", false, false);
  const oldId = "d".repeat(32);
  const replacementId = "e".repeat(32);
  const webhookUrl = `https://hooks.example/notifications/webhooks/${userObjectId}/${accountId}`;
  const masked = { url: "https://hooks.example/..." };
  const provider = vi.fn(async (url: string, init: RequestInit) => {
    if (init.method === "GET" && url.endsWith(`/webhooks/${oldId}`)) {
      return Response.json({ success: true, result: { id: oldId, ...masked } });
    }
    if (init.method === "GET" && url.endsWith(`/webhooks/${replacementId}`)) {
      return Response.json({ success: true, result: { id: replacementId, ...masked } });
    }
    // An external policy keeps the retired destination alive.
    if (init.method === "GET" && url.endsWith("/policies")) {
      return Response.json({ success: true, result: [{ mechanisms: { webhooks: [{ id: oldId }] } }] });
    }
    throw new Error("Unexpected provider request");
  });
  vi.stubGlobal("fetch", provider);
  await enableAdditionalHook(name);
  expect(provider).toHaveBeenCalledTimes(1);
  expect(await stub.getStatus()).toMatchObject({ webhookId: oldId, subscribers: 2 });

  // A previous deployment created a replacement and retained its ID before rejecting the mask.
  await runInDurableObject(stub, async (_instance, state) => state.storage.kv.put("addressMigration", {
    webhookUrl, webhookId: replacementId, apiKey: secret, authHash: await hashWebhookApiKey(secret),
  }));
  await enableAdditionalHook(name, "hook-3");
  expect(await stub.getStatus()).toMatchObject({ webhookId: replacementId, subscribers: 3 });
  expect(provider.mock.calls.every(([, init]) => init.method === "GET")).toBe(true);
});

it.each([403, 503])(
  "does not replace a destination or enable a hook when its live lookup fails with HTTP %s",
  async (status) => {
    const name = `destination-lookup-${status}`;
    const stub = await setup(name, "test_alert", "hook-1", false, false);
    const fetch = vi.fn(async () => new Response(null, { status }));
    vi.stubGlobal("fetch", fetch);
    await expect(enableAdditionalHook(name)).rejects.toThrow(`HTTP ${status}`);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await stub.getStatus()).toMatchObject({ webhookId: "d".repeat(32), subscribers: 1 });
  },
);

it("removes a managed policy when only external-policy subscribers remain", async () => {
  mockProvider(async () => Response.json({ success: true, result: [] }));
  const stub = await setup("mixed-policy");
  await setup("mixed-policy", "test_alert", "hook-2", false, false);
  await stub.disable("hook-1", "test_alert");
  expect((await stub.getStatus()).policies).toEqual([]);
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toEqual([expect.objectContaining({ subscriber: "hook-2" })]);
});

/** Model ANS's immutable webhook fields, mutable policies, and destination deletion cascade. */
async function destinationRecoveryProvider(
  name: string,
  { deleted = false, external = false, loseResponse = "" } = {},
) {
  const stub = await setup(name);
  const oldId = "d".repeat(32);
  const newId = "e".repeat(32);
  const policyId = "b".repeat(32);
  const oldUrl = `https://hooks.example/gatekeeper/cloudflare/webhooks/${userObjectId}/${accountId}`;
  await runInDurableObject(stub, (_instance, state) => state.storage.kv.put("webhookUrl", oldUrl));
  const destinations = new Map<string, { id: string; url: string; secret: string }>();
  if (!deleted) destinations.set(oldId, { id: oldId, url: oldUrl, secret });
  const policies = new Map<
    string,
    {
      id: string;
      name: string;
      description: string;
      alert_type: string;
      enabled: boolean;
      mechanisms: { webhooks: { id: string }[] };
    }
  >([
    [
      policyId,
      {
        id: policyId,
        name: "Keep this policy name",
        description: `Cloudflare OS managed ${userObjectId} test_alert`,
        alert_type: "test_alert",
        enabled: true,
        mechanisms: { webhooks: deleted ? [] : [{ id: oldId }] },
      },
    ],
  ]);
  if (external)
    policies.set("f".repeat(32), {
      id: "f".repeat(32),
      name: "External policy",
      description: "Configured outside Cloudflare OS",
      alert_type: "test_alert",
      enabled: true,
      mechanisms: { webhooks: [{ id: oldId }] },
    });
  const failOnce = (operation: string) => {
    if (loseResponse !== operation) return;
    loseResponse = "";
    throw new Error(`Lost ${operation} response`);
  };
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const resourceId = url.split("/").at(-1)!;
    const webhooks = url.includes("/destinations/webhooks");
    if (init.method === "GET") {
      const result = webhooks
        ? resourceId === "webhooks"
          ? [...destinations.values()]
          : destinations.get(resourceId)
        : resourceId === "policies"
          ? [...policies.values()]
          : policies.get(resourceId);
      return result === undefined
        ? new Response(null, { status: 404 })
        : Response.json({ success: true, result });
    }
    if (webhooks && init.method === "POST") {
      const body = JSON.parse(init.body as string);
      const receiverStub = env.NOTIFICATION_RECEIVER.getByName(name);
      expect(
        await receiverStub.receiveWebhook(
          body.secret,
          "application/json",
          JSON.stringify({
            text: "Hello World! This is a test message sent from https://cloudflare.com. If you can see this, your webhook is configured properly.",
          }),
          new URL(body.url).pathname,
        ),
      ).toBe(204);
      destinations.set(newId, { id: newId, url: body.url, secret: body.secret });
      failOnce("creation");
      return Response.json({ success: true, result: { id: newId } });
    }
    if (!webhooks && init.method === "PUT") {
      policies.set(resourceId, { ...JSON.parse(init.body as string), id: resourceId });
      failOnce("policy update");
      return Response.json({ success: true, result: { id: resourceId } });
    }
    if (init.method === "DELETE") {
      if (webhooks) {
        if (!destinations.delete(resourceId)) return new Response(null, { status: 500 });
        for (const policy of policies.values())
          policy.mechanisms.webhooks = policy.mechanisms.webhooks.filter(
            (item) => item.id !== resourceId,
          );
        failOnce("deletion");
      } else policies.delete(resourceId);
      return Response.json({ success: true });
    }
    throw new Error("Unexpected provider request: webhook URLs and secrets are immutable");
  });
  vi.stubGlobal("fetch", fetch);
  return { stub, oldId, newId, policyId, oldUrl, destinations, policies, fetch };
}

it.each(["", "creation", "policy update", "deletion"])(
  "migrates through a replacement destination and keeps policy IDs across restart (lost: %s)",
  async (loseResponse) => {
    const name = `migrate-${loseResponse}`;
    const provider = await destinationRecoveryProvider(name, { loseResponse });
    if (loseResponse) {
      await expect(enableAdditionalHook(name)).rejects.toThrow(`Lost ${loseResponse} response`);
      if (loseResponse !== "deletion") {
        expect(await sendAlert(provider.stub)).toBe(204);
        expect(
          await provider.stub.receiveWebhook(
            provider.destinations.get(provider.newId)!.secret,
            "application/json",
            payload,
          ),
        ).toBe(204);
      }
      await abortAllDurableObjects();
    }
    await enableAdditionalHook(name);
    const stub = env.NOTIFICATION_RECEIVER.getByName(name);
    expect((await stub.getStatus()).webhookId).toBe(provider.newId);
    expect(provider.destinations.size).toBe(1);
    expect(provider.policies.get(provider.policyId)).toMatchObject({
      name: "Keep this policy name",
      mechanisms: { webhooks: [{ id: provider.newId }] },
    });
    expect(
      provider.fetch.mock.calls.filter(
        ([url, init]) => url.includes("/destinations/webhooks") && init.method === "POST",
      ),
    ).toHaveLength(1);
    expect(provider.fetch.mock.calls.filter(([, init]) => init.method === "PUT")).toHaveLength(1);
    expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(401);
    expect(
      await stub.receiveWebhook(
        provider.destinations.get(provider.newId)!.secret,
        "application/json",
        payload,
      ),
    ).toBe(204);
    await stub.deliverPending();
    expect(
      await runInDurableObject(stub, (_instance, state) => ({
        migration: state.storage.kv.get("addressMigration"),
        retired: [...state.storage.kv.list({ prefix: "retiredDestination:" })].length,
      })),
    ).toEqual({ migration: undefined, retired: 0 });
  },
);

it.each(["", "creation", "policy update"])(
  "repairs a surviving managed policy after destination deletion for existing hooks (lost: %s)",
  async (loseResponse) => {
    const name = `repair-deleted-${loseResponse}`;
    const provider = await destinationRecoveryProvider(name, { deleted: true, loseResponse });
    if (loseResponse) {
      await expect(enableAdditionalHook(name)).rejects.toThrow(`Lost ${loseResponse} response`);
      await abortAllDurableObjects();
    }
    await enableAdditionalHook(name);
    const stub = env.NOTIFICATION_RECEIVER.getByName(name);
    expect(provider.policies.size).toBe(1);
    expect(provider.policies.get(provider.policyId)!.mechanisms.webhooks).toEqual([
      { id: provider.newId },
    ]);
    expect(
      await stub.receiveWebhook(
        provider.destinations.get(provider.newId)!.secret,
        "application/json",
        payload,
      ),
    ).toBe(204);
    await stub.deliverPending();
    expect((await receivedAlerts()).map((alert) => alert.subscriber).toSorted()).toEqual([
      "hook-1",
      "hook-2",
    ]);
  },
);

it("retains external policies and their old verifier until the retired destination is unused", async () => {
  const name = "migrate-external-policy";
  const provider = await destinationRecoveryProvider(name, { external: true });
  await enableAdditionalHook(name);
  expect(provider.destinations.size).toBe(2);
  expect(provider.policies.get("f".repeat(32))!.mechanisms.webhooks).toEqual([
    { id: provider.oldId },
  ]);
  expect(
    await provider.stub.receiveWebhook(
      secret,
      "application/json",
      payload,
      new URL(provider.oldUrl).pathname,
    ),
  ).toBe(204);
  await provider.stub.deliverPending();
  expect(
    await provider.stub.receiveWebhook(secret, "application/json", payload, "/unrelated/path"),
  ).toBe(404);
  await abortAllDurableObjects();
  expect(
    await env.NOTIFICATION_RECEIVER.getByName(name).receiveWebhook(
      secret,
      "application/json",
      payload,
      new URL(provider.oldUrl).pathname,
    ),
  ).toBe(204);
  provider.policies.delete("f".repeat(32));
  await enableAdditionalHook(name);
  const stub = env.NOTIFICATION_RECEIVER.getByName(name);
  expect(provider.destinations.has(provider.oldId)).toBe(false);
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(401);
});

it("reuses a retained destination's existing verifier when returning to its address", async () => {
  const name = "reuse-retired-address";
  const provider = await destinationRecoveryProvider(name);
  const retainedSecret = "1".repeat(64);
  const webhookUrl = `https://hooks.example/notifications/webhooks/${userObjectId}/${accountId}`;
  provider.destinations.set(provider.newId, {
    id: provider.newId,
    url: webhookUrl,
    secret: retainedSecret,
  });
  const authHash = await hashWebhookApiKey(retainedSecret);
  await runInDurableObject(provider.stub, (_instance, state) =>
    state.storage.kv.put(`retiredDestination:${provider.newId}`, {
      accountId,
      userObjectId,
      authHash,
      webhookId: provider.newId,
      webhookUrl,
    }),
  );
  await enableAdditionalHook(name);
  expect((await provider.stub.getStatus()).webhookId).toBe(provider.newId);
  expect(provider.fetch.mock.calls.some(([, init]) => init.method === "POST")).toBe(false);
  expect(await provider.stub.receiveWebhook(retainedSecret, "application/json", payload)).toBe(204);
  await provider.stub.deliverPending();
  expect(provider.destinations.has(provider.oldId)).toBe(false);
});

it("does not commit migration when the replacement destination has an unexpected live URL", async () => {
  const name = "migration-readback-mismatch";
  const provider = await destinationRecoveryProvider(name);
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    const response = await provider.fetch(url, init);
    if (init.method === "GET" && url.endsWith(`/webhooks/${provider.newId}`))
      return Response.json({
        success: true,
        result: { id: provider.newId, url: "https://other.example/hook" },
      });
    return response;
  });
  await expect(enableAdditionalHook(name)).rejects.toThrow("does not match its expected address");
  expect((await provider.stub.getStatus()).webhookId).toBe(provider.oldId);
  expect(provider.fetch.mock.calls.some(([, init]) => init.method === "PUT")).toBe(false);
  expect(await sendAlert(provider.stub)).toBe(204);
});

it.each(["creation", "policy update"])(
  "disconnects both destinations after an interrupted migration (lost: %s)",
  async (loseResponse) => {
    const name = `disconnect-migration-${loseResponse}`;
    const provider = await destinationRecoveryProvider(name, { loseResponse });
    await expect(enableAdditionalHook(name)).rejects.toThrow(`Lost ${loseResponse} response`);
    const error = await provider.stub.revokeWithToken("test-access").then(
      () => undefined,
      (caught: Error) => caught,
    );
    expect(error).toBeUndefined();
    expect(provider.policies.size).toBe(0);
    expect(provider.destinations.size).toBe(0);
    expect(await provider.stub.receiveWebhook(secret, "application/json", payload)).toBe(410);
  },
);

it("isolates configured policies, shares canonical settings, and cleans up only the last managed subscriber", async () => {
  const policies = new Map<string, Record<string, unknown>>();
  const deleted: string[] = [];
  let nextId = 1;
  mockProvider(async (url: string, init: RequestInit) => {
    if (init.method === "POST") {
      const id = String(nextId++).padStart(32, "0");
      policies.set(id, { ...JSON.parse(init.body as string), id });
      return Response.json({ success: true, result: { id } });
    }
    if (init.method === "DELETE") {
      const id = url.split("/").at(-1)!;
      deleted.push(id);
      policies.delete(id);
      return Response.json({ success: true });
    }
    return Response.json({ success: true, result: [...policies.values()] });
  });
  const first = { filters: { product: ["workers"], limit: ["100"] }, alertInterval: "30m" };
  const second = { filters: { product: ["workers"], limit: ["200"] }, alertInterval: "30m" };
  const stub = await setup("configured", "test_alert", "a", false, true, first);
  await setup("configured", "test_alert", "b", false, true, second);
  await setup("configured", "test_alert", "a-shared", false, true, {
    alertInterval: "30m",
    filters: { limit: ["100"], product: ["workers"] },
  });
  await setup("configured", "test_alert", "external", false, false);
  expect(policies.size).toBe(2);
  const ids = [...policies.keys()];
  const body = (id: string) => JSON.stringify({ ...JSON.parse(payload), policy_id: id });
  expect(await sendAlert(stub, body(ids[0]!))).toBe(204);
  expect((await receivedAlerts()).map((alert) => alert.subscriber).toSorted()).toEqual([
    "a",
    "a-shared",
    "external",
  ]);
  await setGadgetBehavior();
  expect(await sendAlert(stub, body(ids[1]!))).toBe(204);
  expect((await receivedAlerts()).map((alert) => alert.subscriber).toSorted()).toEqual([
    "b",
    "external",
  ]);
  await stub.disable("a", "test_alert");
  expect(deleted).toEqual([]);
  await stub.disable("a-shared", "test_alert");
  expect(deleted).toEqual([ids[0]]);
  expect(policies.size).toBe(1);
  await stub.revokeWithToken("test-access");
  expect(deleted).toContain(ids[1]);
  expect((await stub.getStatus()).subscribers).toBe(0);
});

it("recovers a configured policy after a lost POST without duplicating or widening it", async () => {
  let created: Record<string, unknown> | undefined;
  let posts = 0;
  mockProvider(async (_url: string, init: RequestInit) => {
    if (init.method === "POST") {
      posts++;
      created = { ...JSON.parse(init.body as string), id: "b".repeat(32) };
      throw new Error("Lost POST response");
    }
    return Response.json({ success: true, result: created ? [created] : [] });
  });
  const policy = { filters: { limit: ["100"], product: ["workers"] } };
  await expect(
    setup("lost-configured", "test_alert", "hook-1", false, true, policy),
  ).rejects.toThrow("Lost POST");
  const pending = env.NOTIFICATION_RECEIVER.getByName("lost-configured");
  expect(
    await runInDurableObject(pending, (_instance, state) => state.storage.getAlarm()),
  ).not.toBeNull();
  const stub = await setup("lost-configured", "test_alert", "hook-1", false, true, policy);
  expect(posts).toBe(1);
  expect(await runInDurableObject(stub, (_instance, state) => state.storage.getAlarm())).toBeNull();
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toHaveLength(1);
});

it("rejects invalid settings before creating a hook or calling the provider", async () => {
  const fetch = vi.fn(async () => {
    throw new Error("Unexpected provider call");
  });
  vi.stubGlobal("fetch", fetch);
  await expect(
    setup("invalid-config", "test_alert", "hook", false, true, {
      filters: { threshold: ["10"] },
    } as unknown as CloudflareNotificationPolicySettings),
  ).rejects.toThrow("Unsupported ANS filter");
  await expect(
    setup("external-config", "test_alert", "hook", false, false, { alertInterval: "30m" }),
  ).rejects.toThrow("External notification");
  expect(fetch).not.toHaveBeenCalled();
});

it("shows exact configured settings at approval without provisioning and validates before binding", async () => {
  const fetch = vi.fn(async () => {
    throw new Error("Unexpected provider call before approval");
  });
  vi.stubGlobal("fetch", fetch);
  const accountId = "9".repeat(32);
  const test = env.TEST_HOOKS.getByName("notification-approval");
  const settings = { filters: { product: ["workers"], limit: ["100"] }, alertInterval: "30m" };
  const { descriptions, error } = await test.subscribeNotification(
    { accountId, userObjectId },
    {
      alertType: "billing_usage_alert",
      policy: settings,
    },
  );
  expect(error).toBeNull();
  expect(descriptions).toHaveLength(1);
  expect(descriptions[0]!.description).toContain(
    JSON.stringify(
      { alertInterval: "30m", filters: { limit: ["100"], product: ["workers"] } },
      null,
      2,
    )
      .split("\n")
      .map((line) => `    ${line}`)
      .join("\n"),
  );
  expect(descriptions[0]!.title).toContain(accountId);
  expect(descriptions[0]!.description).toContain("only that policy");
  const status = await env.NOTIFICATION_RECEIVER.getByName(
    notificationReceiverName(userObjectId, accountId),
  ).getStatus();
  expect(status).toMatchObject({ installed: false, subscribers: 0, policies: [] });
  expect(fetch).not.toHaveBeenCalled();
  const invalid = await test.subscribeNotification(
    { accountId, userObjectId },
    {
      alertType: "billing_usage_alert",
      createPolicy: false,
      policy: settings,
    },
  );
  expect(invalid.error).toContain("External notification");
  expect(invalid.descriptions).toEqual([]);
});

it("routes and cleans up historical hooks that lack configuration identity without recreating their policy", async () => {
  const stub = await setup("legacy-hook");
  await runInDurableObject(stub, (_instance, state) => {
    const stored = state.storage.kv.get<{
      props: { policyKey?: string };
      initiator: Fetcher<NotificationTestHooks>;
    }>("hook:hook-1")!;
    delete stored.props.policyKey;
    state.storage.kv.put("hook:hook-1", stored);
    (stored.initiator as Fetcher<NotificationTestHooks> & Partial<Disposable>)[Symbol.dispose]?.();
  });
  const calls: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push(`${init.method}:${url}`);
      return Response.json({ success: true, result: [] });
    }),
  );
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toHaveLength(1);
  expect(calls).toEqual([]);
  await stub.disable("hook-1", "test_alert");
  expect(calls.filter((call) => call.startsWith("DELETE:"))).toEqual([
    expect.stringContaining(`/policies/${"b".repeat(32)}`),
  ]);
});

it("rejects an enable from another connection owner before provider calls or delivery changes", async () => {
  const stub = await setup("owner-isolation");
  const fetch = vi.fn(async () => {
    throw new Error("Unexpected provider call");
  });
  vi.stubGlobal("fetch", fetch);
  await expect(
    runInDurableObject(stub, async (instance, state) => {
      const exports = state.exports as unknown as {
        NotificationTestHooks(options: object): Fetcher<NotificationTestHooks>;
      };
      await instance.enable(
        { accountId, userObjectId: "f".repeat(64), hookId: "foreign", alertType: "test_alert" },
        exports.NotificationTestHooks({ props: { hookId: "foreign" } }) as unknown as Parameters<
          typeof instance.enable
        >[1],
      );
    }),
  ).rejects.toThrow("another account");
  expect(fetch).not.toHaveBeenCalled();
  expect((await stub.getStatus()).subscribers).toBe(1);
});

it("accepts before a blocked callback and lets disable finish without waiting for it", async () => {
  const stub = await setup("async-acceptance", "test_alert", "hook-1", false, false);
  await env.NOTIFICATION_TEST_HOOKS.blockCallback();
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(204);
  expect(await receivedAlerts()).toEqual([]);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 1 });
  const delivery = stub.deliverPending();
  await env.NOTIFICATION_TEST_HOOKS.waitUntilCallbackBlocked();
  await stub.disable("hook-1", "test_alert");
  expect(await stub.getStatus()).toMatchObject({ subscribers: 0, pendingDeliveries: 0 });
  await env.NOTIFICATION_TEST_HOOKS.releaseCallback();
  await delivery;
});

it("does not let an unrelated managed alert type reject an external-policy notification", async () => {
  const name = "independent-routing";
  const stub = await setup(name, "other_alert");
  await setup(name, "test_alert", "external", false, false);
  const { policy_id: _policy, ...withoutPolicy } = JSON.parse(payload);
  expect(await sendAlert(stub, JSON.stringify(withoutPolicy))).toBe(204);
  expect(await receivedAlerts()).toEqual([expect.objectContaining({ subscriber: "external" })]);
});

it("retains accepted work across receiver restart", async () => {
  const name = "durable-handoff";
  const stub = await setup(name);
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(204);
  await abortAllDurableObjects();
  const restarted = env.NOTIFICATION_RECEIVER.getByName(name);
  await runDurableObjectAlarm(restarted);
  expect(await receivedAlerts()).toHaveLength(1);
  expect(await restarted.getStatus()).toMatchObject({ pendingDeliveries: 0 });
});

it("rejects over-capacity enqueue without acknowledging lost work", async () => {
  const stub = await setup("bounded-handoff");
  await sendAlert(stub);
  const notification = await parseNotificationWebhook(payload, accountId);
  await runInDurableObject(stub, (_instance, state) => {
    const queue = new HookDeliveryQueue(state.storage.kv, () => {});
    for (let i = 0; i < 1000; ++i)
      queue.enqueue("hook-1", `queued-${i}`, notification, Date.now() + 60_000);
  });
  const body = JSON.stringify({ ...JSON.parse(payload), ts: 1234567891 });
  expect(await stub.receiveWebhook(secret, "application/json", body)).toBe(503);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 1000 });
});

it("enforces the byte budget without charging for an already accepted event", async () => {
  const stub = await setup("byte-bounded-handoff");
  const notification = await parseNotificationWebhook(payload, accountId);
  await runInDurableObject(stub, (_instance, state) => {
    const queue = new HookDeliveryQueue(state.storage.kv, () => {});
    queue.enqueue("hook-1", notification.id, notification, Date.now() + 60_000, 16 * 1024 * 1024);
  });
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(204);
  const different = JSON.stringify({ ...JSON.parse(payload), ts: 1234567891 });
  expect(await stub.receiveWebhook(secret, "application/json", different)).toBe(503);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 1 });
});

it("migrates an accepted delivery and a recent receipt from the old receiver", async () => {
  const stub = await setup("migrate-deliveries");
  const queued = await parseNotificationWebhook(payload, accountId);
  const duplicate = JSON.stringify({ ...JSON.parse(payload), ts: 1234567891 });
  const receipt = await parseNotificationWebhook(duplicate, accountId);
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.kv.delete("deliveryQueueReady");
    state.storage.sql.exec(`CREATE TABLE notification_receipts (
      notification_id TEXT, hook_id TEXT, delivered_at INTEGER)`);
    state.storage.sql.exec(`CREATE TABLE notification_deliveries (
      notification_id TEXT, hook_id TEXT, notification TEXT, attempts INTEGER, next_attempt INTEGER)`);
    state.storage.sql.exec(
      "INSERT INTO notification_receipts VALUES (?, ?, ?)", receipt.id, "hook-1", Date.now(),
    );
    state.storage.sql.exec(
      "INSERT INTO notification_deliveries VALUES (?, ?, ?, ?, ?)",
      queued.id, "hook-1", JSON.stringify(queued), 1, Date.now(),
    );
  });
  expect(await stub.receiveWebhook(secret, "application/json", duplicate)).toBe(204);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 1, retryingDeliveries: 1 });
  await stub.deliverPending();
  expect(await receivedAlerts()).toEqual([expect.objectContaining({ id: queued.id })]);
  expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 0 });
});

it("durably retries a disconnected account's transient provider cleanup failure", async () => {
  const stub = await setup(notificationReceiverName(userObjectId, accountId));
  const account = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userObjectId));
  await account.registerNotificationAccount(accountId);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response("{}", { status: 503 })),
  );
  const error = await account.revoke().then(
    () => undefined,
    (caught: Error) => caught,
  );
  expect(error?.message).toContain("HTTP 503");
  expect(
    await runInDurableObject(account, (_instance, state) => state.storage.getAlarm()),
  ).not.toBeNull();
  expect(await account.hasNotificationGrant()).toBe(false);
  expect(await sendAlert(stub)).toBe(410);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ success: true, result: [] })),
  );
  await runDurableObjectAlarm(account);
  expect(
    await runInDurableObject(account, (_instance, state) => [...state.storage.kv.list()]),
  ).toEqual([]);
  expect(await stub.getStatus()).toMatchObject({
    installed: false,
    suspended: true,
    subscribers: 0,
  });
});

it("finishes disconnect after a lost webhook deletion response and receiver restart", async () => {
  const account = env.USER_ACCOUNT.getByName("lost-webhook-deletion-response");
  const owner = { userObjectId: account.id.toString(), accountId };
  const name = notificationReceiverName(owner.userObjectId, accountId);
  const stub = env.NOTIFICATION_RECEIVER.getByName(name);
  const webhookUrl = `https://hooks.example/notifications/webhooks/${owner.userObjectId}/${accountId}`;
  await runInDurableObject(account, (_instance, state) => {
    state.storage.kv.put("refreshToken", "test-refresh");
    state.storage.kv.put("accessToken", { token: "test-access", expires: Date.now() + 86400_000 });
    state.storage.kv.put("grantedScopes", ["notifications.write"]);
  });
  await runInDurableObject(stub, (_instance, state) => {
    state.storage.kv.put("owner", owner);
    state.storage.kv.put("installation", { ...owner, webhookId: "d".repeat(32) });
    state.storage.kv.put("webhookUrl", webhookUrl);
    state.storage.kv.put("setupComplete", true);
  });
  await account.registerNotificationAccount(accountId);
  let deleted = false;
  const fetch = mockProvider(async (_url, init) => {
    if (init.method === "DELETE") {
      deleted = true;
      return Response.json({ success: false, errors: [{ code: 15000 }] }, { status: 500 });
    }
    return Response.json({
      success: true,
      result: deleted
        ? []
        : [
            {
              id: "d".repeat(32),
              url: webhookUrl,
            },
          ],
    });
  });
  const error = await account.revoke().then(
    () => undefined,
    (caught: Error) => caught,
  );
  expect(error?.message).toContain("HTTP 500");
  expect(await account.hasNotificationGrant()).toBe(false);
  expect(await sendAlert(stub)).toBe(410);
  await abortAllDurableObjects();
  const restarted = env.USER_ACCOUNT.getByName("lost-webhook-deletion-response");
  await runDurableObjectAlarm(restarted);
  expect(fetch.mock.calls.filter(([, init]) => init.method === "DELETE")).toHaveLength(1);
  expect(
    await runInDurableObject(restarted, (_instance, state) => [...state.storage.kv.list()]),
  ).toEqual([]);
  expect(await env.NOTIFICATION_RECEIVER.getByName(name).getStatus()).toMatchObject({
    installed: false,
    suspended: true,
    subscribers: 0,
  });
});

it("bounds a hanging handoff and remembers a late success without redelivery", async () => {
  const stub = await setup("handoff-timeout", "test_alert", "hook-1", false, false);
  await env.NOTIFICATION_TEST_HOOKS.blockCallback();
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(204);
  try {
    const delivery = stub.deliverPending();
    await env.NOTIFICATION_TEST_HOOKS.waitUntilCallbackBlocked();
    await delivery;
    expect(await stub.getStatus()).toMatchObject({ pendingDeliveries: 1, retryingDeliveries: 1 });
  } finally {
    await env.NOTIFICATION_TEST_HOOKS.releaseCallback();
  }
  await expect.poll(async () => (await stub.getStatus()).pendingDeliveries).toBe(0);
  expect(await sendAlert(stub)).toBe(204);
  expect(await receivedAlerts()).toHaveLength(1);
}, 15_000);

it("pauses accepted handoffs after grant expiry and resumes after reauthorization", async () => {
  const stub = await setup("queued-grant-expiry");
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(204);
  const account = env.USER_ACCOUNT.get(env.USER_ACCOUNT.idFromString(userObjectId));
  await runInDurableObject(account, (_instance, state) =>
    state.storage.kv.put("credentialsExpired", true),
  );
  await stub.deliverPending();
  expect(await receivedAlerts()).toEqual([]);
  expect(await stub.getStatus()).toMatchObject({
    pendingDeliveries: 1,
    credentials: "reconnect_required",
  });
  await runInDurableObject(account, (_instance, state) =>
    state.storage.kv.delete("credentialsExpired"),
  );
  await retryPending(stub);
  expect(await receivedAlerts()).toHaveLength(1);
});

it("does not accelerate policy-cleanup backoff when a delivery alarm fires", async () => {
  const name = "independent-alarm-deadlines";
  const stub = await setup(name);
  await setup(name, "test_alert", "hook-2", false, false);
  const fetch = vi.fn(async () => new Response("{}", { status: 503 }));
  vi.stubGlobal("fetch", fetch);
  await expectDisableFailure(stub, "HTTP 503");
  fetch.mockClear();
  expect(await stub.receiveWebhook(secret, "application/json", payload)).toBe(204);
  await runInDurableObject(stub, (instance) => instance.alarm());
  expect(await receivedAlerts()).toEqual([expect.objectContaining({ subscriber: "hook-2" })]);
  expect(fetch).not.toHaveBeenCalled();
  expect(await stub.getStatus()).toMatchObject({
    pendingDeliveries: 0,
    policies: [{ policyId: "b".repeat(32) }],
  });
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ success: true, result: [] })),
  );
  await runDurableObjectAlarm(stub);
  expect(await stub.getStatus()).toMatchObject({ policies: [] });
});
