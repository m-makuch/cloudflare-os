import { useEffect, useRef, useState } from "react";
import { Button, Checkbox, Combobox, Input, Select } from "@cloudflare/kumo";
import type { RpcStub } from "capnweb";
import type { AiChatAuthorInfo, AuthenticatedApi } from "@gadgets/workshop-shared/api";
import type { CloudflareIssueAutomationConfiguratorRpc } from "../../../../gatekeeper-cloudflare/src/configurator/cloudflare-configurator-types";
import { isWorkerIssueAutomationValue, type WorkerIssueAutomation } from "../../../../gatekeeper-cloudflare/src/worker-resource-urls";
import { enableWorkerIssueAutomation, type IssueInvestigationSettings } from "./enableWorkerIssueAutomation";

const TRIGGERS = { occurrences: "Occurrence threshold", recurrence: "Recurrence after inactivity" };
const MODES = { off: "Notifications only", manual: "Investigate on request", automatic: "Investigate automatically" };
const TIMEOUTS = { "5": "5 minutes", "15": "15 minutes", "30": "30 minutes", "60": "60 minutes", "0": "No time limit" };
const MAX_WORKERS = 20;
type Result = { state: "enabling" } | { state: "active"; id: string } | { state: "failed"; detail: string; id?: string };
type ConfiguratorUIHierarchyPage = Awaited<ReturnType<CloudflareIssueAutomationConfiguratorRpc["listIssueWorkers"]>>;
type ConfiguratorUIOption = Awaited<ReturnType<CloudflareIssueAutomationConfiguratorRpc["listAccounts"]>>[number];

export function WorkerIssueAutomationSetup({ api, ui, connectionId, container, onBusyChange }: {
  api: RpcStub<AuthenticatedApi>;
  ui: RpcStub<CloudflareIssueAutomationConfiguratorRpc>;
  connectionId: number;
  container?: HTMLElement | null;
  onBusyChange: (busy: boolean) => void;
}) {
  const [accountQuery, setAccountQuery] = useState("");
  const [accounts, setAccounts] = useState<{ query: string; options: ConfiguratorUIOption[]; error?: string }>();
  const [account, setAccount] = useState<ConfiguratorUIOption>();
  const [workers, setWorkers] = useState<string[]>([]);
  const [trigger, setTrigger] = useState<WorkerIssueAutomation["trigger"]>("occurrences");
  const [value, setValue] = useState("1");
  const [mode, setMode] = useState<keyof typeof MODES>("manual");
  const [modelId, setModelId] = useState("");
  const [models, setModels] = useState<{ options: AiChatAuthorInfo[]; preferred?: string | null; error?: string }>();
  const [timeout, setTimeoutMinutes] = useState<keyof typeof TIMEOUTS>("15");
  const [review, setReview] = useState(false);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);
  const inProgress = useRef(false);
  const workspaces = useRef(new Map<string, string>());
  const [reload, setReload] = useState(0);

  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      ui.listAccounts(accountQuery).then(
        options => { if (active) setAccounts({ query: accountQuery, options }); },
        () => { if (active) setAccounts({ query: accountQuery, options: [], error: "Could not load Cloudflare accounts." }); },
      );
    }, accountQuery ? 200 : 0);
    return () => { active = false; window.clearTimeout(timer); };
  }, [ui, accountQuery, reload]);

  const aiWanted = mode !== "off";
  useEffect(() => {
    if (!aiWanted) return;
    let active = true;
    Promise.all([api.listModels(), api.getPreferredModel()]).then(
      ([options, preferred]) => { if (active) setModels({ options, preferred }); },
      () => { if (active) setModels({ options: [], error: "Could not load language models." }); },
    );
    return () => { active = false; };
  }, [aiWanted, api, reload]);

  const selectedModel = models?.options.find(m => m.id === (modelId || models.preferred)) ??
    (!modelId && models?.options.length === 1 ? models.options[0] : undefined);
  const validValue = /^[1-9][0-9]*$/.test(value) && isWorkerIssueAutomationValue(trigger, Number(value));
  const ready = Boolean(account && workers.length && validValue && (!aiWanted || selectedModel));
  const started = Object.keys(results).length > 0;
  const pending = workers.filter(worker => results[worker]?.state !== "active");

  async function enable() {
    if (!account || !ready || !review || inProgress.current) return;
    inProgress.current = true;
    onBusyChange(true);
    setBusy(true);
    const ai: IssueInvestigationSettings | undefined = aiWanted && selectedModel ? {
      modelId: selectedModel.id, automatic: mode === "automatic",
      ...(timeout !== "0" ? { maxDurationMs: Number(timeout) * 60_000 } : {}),
    } : undefined;
    try {
      for (const workerName of pending) {
        setResults(prev => ({ ...prev, [workerName]: { state: "enabling" } }));
        try {
          const id = await enableWorkerIssueAutomation(api, connectionId, account.value,
            { workerName, trigger, value: Number(value) }, ai, workspaces.current.get(workerName),
            id => workspaces.current.set(workerName, id));
          setResults(prev => ({ ...prev, [workerName]: { state: "active", id } }));
        } catch (error) {
          const detail = error instanceof Error ? error.message : "Could not enable this automation.";
          const id = workspaces.current.get(workerName);
          setResults(prev => ({ ...prev, [workerName]: { state: "failed", detail, id } }));
        }
      }
    } finally {
      inProgress.current = false;
      onBusyChange(false);
      setBusy(false);
    }
  }

  const accountResults = accounts?.query === accountQuery ? accounts : undefined;
  if (review && account) return (
    <section aria-label="Review Worker issue automations" className="grid gap-4 border-t border-kumo-line pt-4">
      <h3 className="text-base font-semibold">Review and enable</h3>
      <dl className="grid gap-2 text-sm">
        <div><dt className="font-medium">Cloudflare account</dt><dd>{account.title}</dd></div>
        <div><dt className="font-medium">Trigger</dt><dd>{trigger === "occurrences" ? `After ${value} occurrence${value === "1" ? "" : "s"}` : `On recurrence after ${value} hour${value === "1" ? "" : "s"} of inactivity`}</dd></div>
        <div><dt className="font-medium">Investigations</dt><dd>{MODES[mode]}{aiWanted && selectedModel && ` · ${selectedModel.name} · ${TIMEOUTS[timeout]}`}</dd></div>
      </dl>
      <p className="text-sm text-kumo-subtle">OS enables a separate automation for each Worker. Automations for the same Worker share an inbox and its investigation settings. To add an automation to an existing inbox, use its current settings.</p>
      <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line" aria-live="polite">
        {workers.map(worker => {
          const result = results[worker];
          return <li key={worker} className="grid gap-1 break-words px-3 py-2 text-sm">
            <span className="font-medium">{worker}</span>
            {result?.state === "active" && <span className="text-kumo-success">Active · <a className="underline" href={`/workspace/${result.id}`}>Open inbox for {worker}</a></span>}
            {result?.state === "enabling" && <span>Enabling…</span>}
            {result?.state === "failed" && <>
              <span className="text-kumo-danger">Could not enable: {result.detail}</span>
              {result.id && <a className="underline" href={`/workspace/${result.id}`} target="_blank" rel="noreferrer">Open inbox for {worker}</a>}
            </>}
          </li>;
        })}
      </ul>
      <div className="flex justify-end gap-2">
        {!started && <Button variant="secondary" onClick={() => setReview(false)}>Back</Button>}
        {pending.length > 0 && <Button variant="primary" loading={busy} disabled={busy} onClick={() => void enable()}>
          {started ? "Retry unsuccessful setups" : `Create and enable ${workers.length === 1 ? "automation" : `${workers.length} automations`}`}
        </Button>}
      </div>
    </section>
  );

  return (
    <section className="grid gap-4 border-t border-kumo-line pt-4" aria-label="Worker issue setup">
      <Combobox label="Cloudflare account" items={accountResults?.options ?? []} value={account ?? null}
        itemToStringLabel={option => option.title} isItemEqualToValue={(a, b) => a.value === b.value}
        filter={null} onInputValueChange={(query, details) => {
          if (details.reason === "input-change") setAccountQuery(query);
        }} onOpenChange={open => { if (!open) setAccountQuery(""); }}
        onValueChange={next => {
          if (account?.value !== next?.value) { setAccount(next ?? undefined); setWorkers([]); }
        }}>
        <Combobox.TriggerValue placeholder="Choose an account" />
        <Combobox.Content container={container}>
          <Combobox.Input aria-label="Filter accounts" placeholder="Filter accounts…" />
          <Combobox.Empty>{!accountResults ? "Loading accounts…" : accountResults.error ?? "No accounts found."}</Combobox.Empty>
          <Combobox.List>{(option: ConfiguratorUIOption) => (
            <Combobox.Item key={option.value} value={option}>{option.title}</Combobox.Item>
          )}</Combobox.List>
        </Combobox.Content>
      </Combobox>
      {accountResults?.error && <p role="alert" className="text-sm text-kumo-danger">{accountResults.error} <Button size="sm" onClick={() => setReload(n => n + 1)}>Try again</Button></p>}
      {account && <WorkerChoices key={account.value} ui={ui} accountId={account.value} selected={workers} onChange={setWorkers} />}
      {workers.length > 0 && <>
        <Select label="Trigger for selected Workers" container={container} items={TRIGGERS} value={trigger}
          onValueChange={next => { if (next === "occurrences" || next === "recurrence") { setTrigger(next); setValue("1"); } }} />
        <Input label={trigger === "occurrences" ? "Occurrences" : "Inactivity hours"} inputMode="numeric" value={value}
          onChange={e => setValue(e.target.value)} error={validValue ? undefined : trigger === "occurrences" ? "Enter a positive whole number." : "Enter 1 to 8,760 whole hours."} />
        <Select label="AI investigations" container={container} items={MODES} value={mode}
          onValueChange={next => { if (next === "off" || next === "manual" || next === "automatic") setMode(next); }} />
        {aiWanted && <>
          <Select label="Investigation model" container={container} loading={!models} value={selectedModel?.id ?? ""}
            placeholder={models?.options.length === 0 ? "No language models available" : "Choose a language model"}
            items={(models?.options ?? []).map(model => ({ value: model.id, label: model.name }))}
            onValueChange={next => setModelId(next ?? "")} />
          {models?.error && <p role="alert" className="text-sm text-kumo-danger">{models.error} <Button size="sm" onClick={() => setReload(n => n + 1)}>Try again</Button></p>}
          <Select label="Investigation timeout" container={container} items={TIMEOUTS} value={timeout}
            onValueChange={next => { if (next && Object.hasOwn(TIMEOUTS, next)) setTimeoutMinutes(next as keyof typeof TIMEOUTS); }} />
        </>}
      </>}
      <div className="flex justify-end"><Button variant="primary" disabled={!ready} onClick={() => setReview(true)}>Review and enable</Button></div>
    </section>
  );
}

function WorkerChoices({ ui, accountId, selected, onChange }: {
  ui: RpcStub<CloudflareIssueAutomationConfiguratorRpc>;
  accountId: string;
  selected: string[];
  onChange: (workers: string[]) => void;
}) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState<ConfiguratorUIHierarchyPage>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [request, setRequest] = useState<{ query: string; cursor: string | null; attempt: number }>({ query: "", cursor: null, attempt: 0 });
  useEffect(() => {
    let active = true;
    const timer = window.setTimeout(() => {
      ui.listIssueWorkers(accountId, request.query, request.cursor).then(next => {
        if (!active) return;
        const unavailable = next.unavailable;
        if (unavailable) setError(unavailable);
        else setPage(previous => !request.cursor || !previous ? next : {
          ...next, items: [...new Map([...previous.items, ...next.items].map(item => [item.id, item])).values()],
        });
      }, () => { if (active) setError("Could not load Workers."); }).finally(() => { if (active) setLoading(false); });
    }, request.cursor || !request.query ? 0 : 200);
    return () => { active = false; window.clearTimeout(timer); };
  }, [accountId, request, ui]);
  const load = (next: typeof request) => { setLoading(true); setError(""); setRequest(next); };

  return <fieldset className="grid gap-2">
    <legend className="pb-1 text-sm font-medium">Workers</legend>
    <Input label="Search Workers" value={query} onChange={e => {
      const next = e.target.value;
      setQuery(next); setPage(undefined); load({ query: next, cursor: null, attempt: 0 });
    }} />
    <p className="text-sm text-kumo-subtle">{selected.length} selected{selected.length === MAX_WORKERS ? ` (maximum ${MAX_WORKERS} per batch)` : ""}. Each Worker gets its own inbox.</p>
    {selected.length > 0 && <ul aria-label="Selected Workers" className="flex flex-wrap gap-2">
      {selected.map(name => <li key={name}><Button size="sm" variant="secondary" aria-label={`Remove ${name}`} onClick={() => onChange(selected.filter(value => value !== name))}>{name} ×</Button></li>)}
    </ul>}
    {page?.items.length ? <div className="grid max-h-64 gap-2 overflow-y-auto rounded-lg border border-kumo-line p-3">
      {page.items.map(item => <Checkbox key={item.id} label={item.title} checked={selected.includes(item.id)}
        disabled={selected.length >= MAX_WORKERS && !selected.includes(item.id)}
        onCheckedChange={checked => onChange(checked ? [...selected, item.id] : selected.filter(value => value !== item.id))} />)}
    </div> : !loading && !error && <p className="text-sm text-kumo-subtle">No Workers found.</p>}
    {loading && <p role="status" className="text-sm">Loading Workers…</p>}
    {error && <p role="alert" className="text-sm text-kumo-danger">{error} <Button size="sm" onClick={() => load({ ...request, attempt: request.attempt + 1 })}>Try again</Button></p>}
    {page?.nextCursor && !error && <Button size="sm" className="justify-self-start" disabled={loading}
      onClick={() => load({ query, cursor: page.nextCursor ?? null, attempt: 0 })}>Load more Workers</Button>}
  </fieldset>;
}
