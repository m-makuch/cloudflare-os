import { useCallback, useEffect, useRef, useState } from "react";
import { Button, Select } from "@cloudflare/kumo";
import type { RpcStub } from "capnweb";
import type { AiChatAuthorInfo, AuthenticatedApi } from "@gadgets/workshop-shared/api";
import type { ResourceConfiguratorFrame } from "@gadgets/workshop-shared/gatekeeper";
import { WORKER_ISSUE_AUTOMATION_URL_PATTERN, parseWorkerIssueAutomationUrl, type WorkerIssueAutomation } from "../../../../gatekeeper-cloudflare/src/worker-resource-urls";
import SandboxedResourceConfigurator from "../../SandboxedResourceConfigurator";
import { enableWorkerIssueAutomation, type IssueInvestigationSettings } from "./enableWorkerIssueAutomation";

const MODES = { off: "Notifications only", manual: "Investigate on request", automatic: "Investigate automatically" };
const TIMEOUTS = { "5": "5 minutes", "15": "15 minutes", "30": "30 minutes", "60": "60 minutes", "0": "No time limit" };
const MAX_WORKERS = 20;
type Result = { state: "enabling" } | { state: "active"; id: string } | { state: "failed"; detail: string; id?: string };
type Batch = { accountId: string; workers: WorkerIssueAutomation[] };

function parseBatch(urls: string[]): Batch {
  const invalid = () => new Error("Select 1 to 20 distinct Workers in the same account with a shared trigger.");
  if (!Array.isArray(urls) || !urls.length || urls.length > MAX_WORKERS) throw invalid();
  const names = new Set<string>();
  let first: NonNullable<ReturnType<typeof parseWorkerIssueAutomationUrl>> | undefined;
  const workers = urls.map(url => {
    let parsed;
    try { parsed = parseWorkerIssueAutomationUrl(url); } catch { throw invalid(); }
    if (!parsed) throw invalid();
    first ??= parsed;
    const rule = parsed.issueAutomation;
    if (parsed.accountId !== first.accountId || rule.trigger !== first.issueAutomation.trigger ||
        rule.value !== first.issueAutomation.value || names.has(rule.workerName)) throw invalid();
    names.add(rule.workerName);
    return rule;
  });
  return { accountId: first!.accountId, workers };
}

export const WorkerIssueAutomationSetup = ({ api, frame, connectionId, container, onBusyChange }: {
  api: RpcStub<AuthenticatedApi>;
  frame: ResourceConfiguratorFrame;
  connectionId: number;
  container?: HTMLElement | null;
  onBusyChange: (busy: boolean) => void;
}) => {
  const [mode, setMode] = useState<keyof typeof MODES>("manual");
  const [modelId, setModelId] = useState("");
  const [models, setModels] = useState<{ options: AiChatAuthorInfo[]; preferred?: string | null; error?: string }>();
  const [timeout, setTimeoutMinutes] = useState<keyof typeof TIMEOUTS>("15");
  const [batch, setBatch] = useState<Batch>();
  const [selectionReady, setSelectionReady] = useState<boolean | null>(null);
  const [selectionError, setSelectionError] = useState<string>();
  const [collecting, setCollecting] = useState(false);
  const [results, setResults] = useState<Record<string, Result>>({});
  const [busy, setBusy] = useState(false);
  const inProgress = useRef(false);
  const workspaces = useRef(new Map<string, string>());
  const [reload, setReload] = useState(0);
  const [collector, setCollector] = useState<{ collect: () => Promise<string[]> } | null>(null);
  // Store the callback without asking React to invoke it as a state updater.
  const onCollectorChange = useCallback((collect: (() => Promise<string[]>) | null) => {
    setCollector(collect ? { collect } : null);
  }, []);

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
  const ready = !aiWanted || Boolean(selectedModel);
  const started = Object.keys(results).length > 0;
  const pending = batch?.workers.filter(worker => results[worker.workerName]?.state !== "active") ?? [];

  async function review() {
    if (!collector || !selectionReady || !ready || inProgress.current) return;
    inProgress.current = true;
    onBusyChange(true);
    setCollecting(true);
    setSelectionError(undefined);
    try {
      setBatch(parseBatch(await collector.collect()));
    } catch (error) {
      setSelectionError(error instanceof Error ? error.message : "Could not read the Worker selection.");
    } finally {
      inProgress.current = false;
      onBusyChange(false);
      setCollecting(false);
    }
  }

  async function enable() {
    if (!batch || !ready || inProgress.current) return;
    inProgress.current = true;
    onBusyChange(true);
    setBusy(true);
    const ai: IssueInvestigationSettings | undefined = aiWanted && selectedModel ? {
      modelId: selectedModel.id, automatic: mode === "automatic",
      ...(timeout !== "0" ? { maxDurationMs: Number(timeout) * 60_000 } : {}),
    } : undefined;
    try {
      for (const config of pending) {
        const { workerName } = config;
        setResults(prev => ({ ...prev, [workerName]: { state: "enabling" } }));
        try {
          const id = await enableWorkerIssueAutomation(api, connectionId, batch.accountId,
            config, ai, workspaces.current.get(workerName), id => workspaces.current.set(workerName, id));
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

  const trigger = batch?.workers[0];
  return <>
    <SandboxedResourceConfigurator frame={frame} topOffset={10} hidden={Boolean(batch)}
      acceptedResourceUrlPatterns={[WORKER_ISSUE_AUTOMATION_URL_PATTERN]}
      onSelectionReadyChange={setSelectionReady} onCollectResourceUrlsChange={onCollectorChange} />
    {batch && trigger ? (
      <section aria-label="Review Worker issue automations" className="grid gap-4 border-t border-kumo-line pt-4">
        <h3 className="text-base font-semibold">Review and enable</h3>
        <dl className="grid gap-2 text-sm">
          <div><dt className="font-medium">Cloudflare account ID</dt><dd>{batch.accountId}</dd></div>
          <div><dt className="font-medium">Trigger</dt><dd>{trigger.trigger === "occurrences"
            ? `After ${trigger.value} occurrence${trigger.value === 1 ? "" : "s"}`
            : `On recurrence after ${trigger.value} hour${trigger.value === 1 ? "" : "s"} of inactivity`}</dd></div>
          <div><dt className="font-medium">Investigations</dt><dd>{MODES[mode]}{aiWanted && selectedModel && ` · ${selectedModel.name} · ${TIMEOUTS[timeout]}`}</dd></div>
        </dl>
        <p className="text-sm text-kumo-subtle">OS enables a separate automation for each Worker. Automations for the same Worker share an inbox and its investigation settings. To add an automation to an existing inbox, use its current settings.</p>
        <ul className="divide-y divide-kumo-line rounded-lg border border-kumo-line" aria-live="polite">
          {batch.workers.map(({ workerName }) => {
            const result = results[workerName];
            return <li key={workerName} className="grid gap-1 break-words px-3 py-2 text-sm">
              <span className="font-medium">{workerName}</span>
              {result?.state === "active" && <span className="text-kumo-success">Active · <a className="underline" href={`/workspace/${result.id}`}>Open inbox for {workerName}</a></span>}
              {result?.state === "enabling" && <span>Enabling…</span>}
              {result?.state === "failed" && <>
                <span className="text-kumo-danger">Could not enable: {result.detail}</span>
                {result.id && <a className="underline" href={`/workspace/${result.id}`} target="_blank" rel="noreferrer">Open inbox for {workerName}</a>}
              </>}
            </li>;
          })}
        </ul>
        <div className="flex justify-end gap-2">
          {!started && <Button variant="secondary" onClick={() => setBatch(undefined)}>Back</Button>}
          {pending.length > 0 && <Button variant="primary" loading={busy} disabled={busy || !ready} onClick={() => void enable()}>
            {started ? "Retry unsuccessful setups" : `Create and enable ${batch.workers.length === 1 ? "automation" : `${batch.workers.length} automations`}`}
          </Button>}
        </div>
      </section>
    ) : (
      <section className="grid gap-4 border-t border-kumo-line pt-4" aria-label="Investigation settings">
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
        {selectionError && <p role="alert" className="text-sm text-kumo-danger">{selectionError}</p>}
        <div className="flex justify-end"><Button variant="primary" loading={collecting}
          disabled={!selectionReady || !collector || !ready || collecting} onClick={() => void review()}>Review and enable</Button></div>
      </section>
    )}
  </>;
};
