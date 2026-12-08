import { Autocomplete, Button, Field, h, HierarchyPicker, Notice, RadioCards, Section, TextInput,
  type ConfiguratorUISpec } from "@gadgets/configurator-ui";
import type { CloudflareIssueAutomationConfiguratorRpc } from "./cloudflare-configurator-types";

type Values = { accountId: string | null; workerName: string | null; workerNames: string | null; trigger: string; value: string | null };
const MAX_WORKERS = 20;
const validWorker = (name: string) => /^[a-zA-Z0-9_-]{1,128}$/.test(name);
const workers = (values: Values) => values.workerNames?.split(",") ?? [];
const resourceUrl = (values: Values, name: string) =>
  `https://dash.cloudflare.com/${values.accountId}/workers/services/view/${encodeURIComponent(name)}/production/issues/automation/${values.trigger}/${values.value}`;

function validValue(trigger: string, value: string | null): boolean {
  return /^[1-9][0-9]*$/.test(value ?? "") && Number.isSafeInteger(Number(value)) &&
    (trigger === "occurrences" || (trigger === "recurrence" && Number(value) <= 365 * 24));
}

export default {
  initial: { accountId: null, workerName: null, workerNames: null, trigger: "occurrences", value: "1" },
  isReady: ({ values, acceptsResourceBatch }) => {
    const selected = acceptsResourceBatch ? workers(values) : [values.workerName ?? ""];
    return /^[a-f0-9]{32}$/i.test(values.accountId ?? "") && validValue(values.trigger, values.value) &&
      selected.length > 0 && selected.length <= MAX_WORKERS && selected.every(validWorker);
  },
  resourceUrl: ({ values }) => resourceUrl(values, values.workerName!),
  resourceUrls: ({ values }) => workers(values).map(name => resourceUrl(values, name)),
  initialValuesFromResourceUrl({ resourceUrl }) {
    const url = new URL(resourceUrl);
    const match = /^\/([a-f0-9]{32})\/workers\/services\/view\/([a-zA-Z0-9_-]{1,128})\/production\/issues\/automation\/(occurrences|recurrence)\/([1-9][0-9]*)$/i.exec(url.pathname);
    if (url.origin !== "https://dash.cloudflare.com" || !match || !validValue(match[3]!, match[4]!)) return {};
    return { accountId: match[1]!, workerName: match[2]!, trigger: match[3]!, value: match[4]! };
  },
  render({ values, setValues, ui, acceptsResourceBatch }) {
    const { accountId, workerName, trigger, value } = values;
    const selected = workers(values);
    const hasSelection = acceptsResourceBatch ? selected.length > 0 : Boolean(workerName);
    return <Section>
      <Field label="Cloudflare account">
        <Autocomplete name="accountId" value={accountId} placeholder="Choose an account"
          loadOptions={query => ui.listAccounts(query)}
          onChange={next => {
            if (next !== accountId) setValues({ accountId: next, workerName: null, workerNames: null });
          }} />
      </Field>
      {accountId && <Field label={acceptsResourceBatch ? "Workers" : "Worker"}
        description={acceptsResourceBatch ? "Select up to 20 Workers. Each Worker gets its own inbox." : "Choose one Worker to receive issue alerts from."}>
        <HierarchyPicker name="workerName" value={workerName} root={{ id: accountId, title: "Workers" }}
          searchPlaceholder="Search Workers…" loadItems={({ query, cursor }) => ui.listIssueWorkers(accountId, query, cursor)}
          loadItem={async name => (await ui.listIssueWorkers(accountId, name, null)).items.find(item => item.id === name) ?? null}
          disabled={acceptsResourceBatch && selected.length >= MAX_WORKERS}
          onChange={next => {
            if (!acceptsResourceBatch) setValues({ workerName: next });
            else if (next && validWorker(next) && !selected.includes(next) && selected.length < MAX_WORKERS) {
              setValues({ workerNames: [...selected, next].join(",") });
            }
          }} />
      </Field>}
      {acceptsResourceBatch && accountId && <Section title={`${selected.length} selected`}>
        {selected.map(name => <div key={name}>
          <Button variant="secondary"
            onClick={() => setValues({ workerNames: selected.filter(worker => worker !== name).join(",") || null })}>
            Remove {name}
          </Button>
        </div>)}
      </Section>}
      {hasSelection && <Field label="Trigger">
        <RadioCards value={trigger} onChange={next => setValues({ trigger: next, value: "1" })} options={[
          { value: "occurrences", title: "Occurrence threshold", description: "Send after the issue reaches this many occurrences." },
          { value: "recurrence", title: "Recurrence after inactivity", description: "Send when the issue recurs after this many hours of inactivity." },
        ]} />
      </Field>}
      {hasSelection && <Field label={trigger === "recurrence" ? "Inactivity hours" : "Occurrences"}>
        <TextInput name="value" value={value} placeholder="1" onChange={next => setValues({ value: next })} />
      </Field>}
      {hasSelection && !validValue(trigger, value) && <Notice tone="error">
        {trigger === "recurrence" ? "Enter a whole number from 1 to 8,760 hours." : "Enter a positive whole number of occurrences."}
      </Notice>}
      {workerName && !acceptsResourceBatch && <Notice>Open the issue inbox after creating it, then review and enable its notification hook in Connections.</Notice>}
    </Section>;
  },
} satisfies ConfiguratorUISpec<CloudflareIssueAutomationConfiguratorRpc, Values>;
