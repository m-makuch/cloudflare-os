// @vitest-environment jsdom
import React, { useEffect, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { RpcStub } from "capnweb";
import type { AuthenticatedApi } from "@gadgets/workshop-shared/api";
import type { ResourceConfiguratorFrame } from "@gadgets/workshop-shared/gatekeeper";
import { workerIssueAutomationUrl } from "../../../../gatekeeper-cloudflare/src/worker-resource-urls";
import type SandboxedResourceConfigurator from "../../SandboxedResourceConfigurator";
import { expect, it, vi } from "vitest";
import { WorkerIssueAutomationSetup } from "./WorkerIssueAutomationSetup";
import { enableWorkerIssueAutomation } from "./enableWorkerIssueAutomation";

const { act } = React;

vi.mock("./enableWorkerIssueAutomation", () => ({ enableWorkerIssueAutomation: vi.fn<typeof enableWorkerIssueAutomation>() }));
const collect = vi.fn<() => Promise<string[]>>();
vi.mock("../../SandboxedResourceConfigurator", () => ({
  default: ({ hidden, onCollectResourceUrlsChange, onSelectionReadyChange }: ComponentProps<typeof SandboxedResourceConfigurator>) => {
    useEffect(() => {
      onCollectResourceUrlsChange?.(collect);
      onSelectionReadyChange?.(true);
    }, [onCollectResourceUrlsChange, onSelectionReadyChange]);
    return <div hidden={hidden} aria-label="Cloudflare configurator" />;
  },
}));
vi.mock("@cloudflare/kumo", () => ({
  Button: ({ loading, ...props }: ComponentProps<"button"> & { loading?: boolean }) => <button aria-busy={loading} {...props} />,
  Select: ({ label, items, value, onValueChange }: {
    label: string;
    items: Record<string, string> | Array<{ value: string; label: string }>;
    value: string;
    onValueChange: (value: string) => void;
  }) => <label>{label}<select value={value} onChange={e => onValueChange(e.target.value)}>
    <option value="">Choose</option>
    {(Array.isArray(items) ? items : Object.entries(items).map(([value, label]) => ({ value, label })))
      .map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
  </select></label>,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("rejects mixed-account selections, keeps the frame on Back, and retries only unsuccessful Workers after approval", async () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const accountId = "a".repeat(32);
  const url = (workerName: string, account = accountId) => workerIssueAutomationUrl(account, { workerName, trigger: "occurrences", value: 1 });
  collect.mockResolvedValueOnce([url("checkout"), url("invoice", "b".repeat(32))])
    .mockResolvedValue([url("checkout"), url("invoice")]);
  const api = {
    listModels: vi.fn<() => Promise<Array<{ id: string; name: string }>>>().mockResolvedValue([{ id: "model", name: "Example model" }]),
    getPreferredModel: vi.fn<() => Promise<string>>().mockResolvedValue("model"),
  };
  const enable = vi.mocked(enableWorkerIssueAutomation);
  enable.mockResolvedValueOnce("checkout-id").mockImplementationOnce(async (...args) => {
    args[6]("invoice-id");
    throw new Error("Provider unavailable");
  }).mockResolvedValueOnce("invoice-id");
  const findButton = (name: string) => [...host.querySelectorAll("button")].find(button => button.textContent === name)!;
  try {
    await act(async () => root.render(<WorkerIssueAutomationSetup api={api as unknown as RpcStub<AuthenticatedApi>}
      frame={{ iframeHtml: "" } as ResourceConfiguratorFrame} connectionId={7} onBusyChange={vi.fn<(busy: boolean) => void>()} />));
    const frame = host.querySelector('[aria-label="Cloudflare configurator"]');
    await act(async () => findButton("Review and enable").click());
    expect(host.querySelector('[role="alert"]')?.textContent).toContain("in the same account");
    expect(enable).not.toHaveBeenCalled();
    await act(async () => findButton("Review and enable").click());
    expect(frame?.hasAttribute("hidden")).toBe(true);
    await act(async () => findButton("Back").click());
    expect(host.querySelector('[aria-label="Cloudflare configurator"]')).toBe(frame);
    expect(frame?.hasAttribute("hidden")).toBe(false);
    await act(async () => findButton("Review and enable").click());
    expect(host.textContent).toContain("checkout");
    expect(host.textContent).toContain("invoice");
    expect(host.textContent).toContain("Investigate on request · Example model · 15 minutes");
    expect(enable).not.toHaveBeenCalled();
    await act(async () => findButton("Create and enable 2 automations").click());
    expect(host.textContent).toContain("Provider unavailable");
    expect(host.querySelector('a[href="/workspace/checkout-id"]')?.textContent).toBe("Open inbox for checkout");
    await act(async () => findButton("Retry unsuccessful setups").click());
    expect(enable.mock.calls.map(call => [call[3].workerName, call[5]])).toEqual([
      ["checkout", undefined], ["invoice", undefined], ["invoice", "invoice-id"],
    ]);
    expect(enable.mock.calls.map(call => call[4])).toEqual(Array.from({ length: 3 }, () => ({ modelId: "model", automatic: false, maxDurationMs: 900_000 })));
    expect(host.textContent?.match(/Active/g)).toHaveLength(2);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});
