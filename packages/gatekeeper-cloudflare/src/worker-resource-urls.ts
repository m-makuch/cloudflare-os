export const DASHBOARD_ORIGIN = "https://dash.cloudflare.com";
export const WORKER_ISSUE_AUTOMATION_URL_PATTERN =
  `${DASHBOARD_ORIGIN}/:accountId/workers/services/view/:workerName/production/issues/automation/:trigger/:value`;

/** Validate and normalize a Cloudflare account ID at an external input boundary. */
export function assertCloudflareAccountId(accountId: string): string {
  if (!/^[a-f\d]{32}$/i.test(accountId)) throw new Error("Invalid Cloudflare account ID.");
  return accountId.toLowerCase();
}

export function workerDashboardUrl(accountId: string, workerName: string, page: string): string {
  return `${DASHBOARD_ORIGIN}/${assertCloudflareAccountId(accountId)}/workers/services/view/` +
    `${encodeURIComponent(workerName)}/production/${page}`;
}

export function workerObservabilityUrl(accountId: string, workerName: string): string {
  return workerDashboardUrl(accountId, workerName, "observability");
}

export type WorkerIssueAutomation = {
  workerName: string;
  trigger: "occurrences" | "recurrence";
  value: number;
};

export function isWorkerIssueAutomationValue(trigger: string, value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 &&
    (trigger === "occurrences" || (trigger === "recurrence" && value <= 365 * 24));
}

export function workerIssueAutomationUrl(accountId: string, rule: WorkerIssueAutomation): string {
  return workerDashboardUrl(accountId, rule.workerName, `issues/automation/${rule.trigger}/${rule.value}`);
}

export function parseWorkerIssueAutomationUrl(url: string): { accountId: string; issueAutomation: WorkerIssueAutomation } | null {
  const parsed = new URL(url);
  const match = /^\/([^/]+)\/workers\/services\/view\/([^/]+)\/production\/issues\/automation\/(occurrences|recurrence)\/([1-9][0-9]*)$/.exec(parsed.pathname);
  if (parsed.origin !== DASHBOARD_ORIGIN || !match) return null;
  const [, account, encodedWorker, trigger, rawValue] = match;
  const workerName = decodeURIComponent(encodedWorker!);
  const value = Number(rawValue);
  if (parsed.search || parsed.hash || parsed.username || parsed.password ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(workerName) ||
      (trigger !== "occurrences" && trigger !== "recurrence") || !isWorkerIssueAutomationValue(trigger, value)) {
    throw new Error("Invalid Worker Issues automation configuration.");
  }
  return { accountId: assertCloudflareAccountId(account!), issueAutomation: { workerName, trigger, value } };
}
