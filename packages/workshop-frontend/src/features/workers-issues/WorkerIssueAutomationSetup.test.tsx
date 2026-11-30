// @vitest-environment jsdom
import React, { type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { RpcStub } from "capnweb";
import type { AuthenticatedApi } from "@gadgets/workshop-shared/api";
import type { CloudflareIssueAutomationConfiguratorRpc } from "../../../../gatekeeper-cloudflare/src/configurator/cloudflare-configurator-types";
import { expect, it, vi } from "vitest";
import { WorkerIssueAutomationSetup } from "./WorkerIssueAutomationSetup";
import { enableWorkerIssueAutomation } from "./enableWorkerIssueAutomation";

const { act } = React;

vi.mock("./enableWorkerIssueAutomation", () => ({ enableWorkerIssueAutomation: vi.fn<typeof enableWorkerIssueAutomation>() }));
vi.mock("@cloudflare/kumo", () => ({
  Button: ({ loading, ...props }: ComponentProps<"button"> & { loading?: boolean }) => <button aria-busy={loading} {...props} />,
  Checkbox: ({ label, checked, onCheckedChange }: { label: string; checked: boolean; onCheckedChange: (checked: boolean) => void }) =>
    <label><input type="checkbox" checked={checked} onChange={e => onCheckedChange(e.target.checked)} />{label}</label>,
  Combobox: Object.assign(({ label, items, value, onValueChange }: {
    label: string;
    items: Array<{ value: string; title: string }>;
    value: { value: string } | null;
    onValueChange: (value: { value: string; title: string } | null) => void;
  }) => <label>{label}<select value={value?.value ?? ""} onChange={e => onValueChange(items.find(item => item.value === e.target.value) ?? null)}>
    <option value="">Choose</option>
    {items.map(item => <option key={item.value} value={item.value}>{item.title}</option>)}
  </select></label>, {
    TriggerValue: () => null, Content: () => null, Input: () => null, Empty: () => null, List: () => null,
  }),
  Input: ({ label, error, ...props }: ComponentProps<"input"> & { label: string; error?: string }) =>
    <label>{label}<input aria-invalid={Boolean(error)} {...props} /></label>,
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

it("preserves Worker selections across searches, asks for approval, and retries only unsuccessful Workers", async () => {
  vi.useFakeTimers();
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const accountId = "a".repeat(32);
  const ui = {
    listAccounts: vi.fn<CloudflareIssueAutomationConfiguratorRpc["listAccounts"]>().mockResolvedValue([{ value: accountId, title: "Example account" }]),
    listIssueWorkers: vi.fn<CloudflareIssueAutomationConfiguratorRpc["listIssueWorkers"]>(async (_accountId, search) => {
      const name = search === "invoice" ? "invoice" : "checkout";
      return { items: [{ id: name, title: name, kind: "leaf" }] };
    }),
  };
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
  const pick = async (selector: string, value: string) => {
    const field = host.querySelector<HTMLInputElement | HTMLSelectElement>(selector)!;
    await act(async () => {
      const prototype = field instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
      field.dispatchEvent(new Event(field instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
    });
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
  };
  try {
    await act(async () => root.render(<WorkerIssueAutomationSetup api={api as unknown as RpcStub<AuthenticatedApi>}
      ui={ui as unknown as RpcStub<CloudflareIssueAutomationConfiguratorRpc>} connectionId={7} onBusyChange={vi.fn<(busy: boolean) => void>()} />));
    await act(async () => { await vi.runOnlyPendingTimersAsync(); });
    await pick("select", accountId);
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
    await pick("fieldset input:not([type=checkbox])", "invoice");
    expect(ui.listIssueWorkers).toHaveBeenLastCalledWith(accountId, "invoice", null);
    await act(async () => host.querySelector<HTMLInputElement>('input[type="checkbox"]')!.click());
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
    vi.useRealTimers();
  }
});
