import type { ConfiguratorUIHierarchyPage, ConfiguratorUIOption } from "@gadgets/configurator-ui";

export type CloudflareAccountConfiguratorValues = {
  accountId?: string | null;
};

export type CloudflareWorkerConfiguratorValues = {
  accountId?: string | null;
  workerName?: string | null;
};

export interface CloudflareAccountConfiguratorRpc {
  listAccounts(query: string): Promise<ConfiguratorUIOption[]>;
}

export interface CloudflareWorkerConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
  listWorkers(accountId: string, query: string): Promise<ConfiguratorUIOption[]>;
}

export interface CloudflareIssueAutomationConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
  listIssueWorkers(accountId: string, query: string, cursor: string | null): Promise<ConfiguratorUIHierarchyPage>;
}

export type CloudflareNotificationsConfiguratorValues = CloudflareAccountConfiguratorValues & {
  status?: string | null;
  statusDetails?: string | null;
};
export type CloudflareNotificationsSetupStatus = {
  summary: string;
  details?: string;
};

export interface CloudflareNotificationsConfiguratorRpc extends CloudflareAccountConfiguratorRpc {
  getSetupStatus(accountId: string): Promise<CloudflareNotificationsSetupStatus>;
}
