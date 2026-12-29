import type { ConnectionSummary, ResolvedConnection } from "./connection-service.ts";

import { expect, it, vi } from "vitest";
import { ActionPolicyService } from "./core/action-policy.ts";
import { resolveExecutionTarget } from "./execution-target.ts";

const account: ConnectionSummary = {
  id: "account",
  service: "example",
  connectionName: "work",
  authType: "api_key",
  configured: true,
  virtual: false,
  default: false,
  profile: { accountId: "user", displayName: "User", grantedScopes: [] },
};
const policy = new ActionPolicyService().createSnapshot(undefined, {
  allowedActions: ["*"],
  blockedActions: [],
  allowedProxies: ["*"],
  allowedConnections: [account.id],
});

it.each(["action", "proxy", "trigger"] as const)(
  "rejects an ungranted %s connection before refreshing credentials",
  async (operation) => {
    const connections = {
      getConnectionSummary: async () => ({ ...account, id: "other" }),
      resolveConnection: vi.fn<() => Promise<ResolvedConnection>>(),
    };
    await expect(resolveExecutionTarget({ connections, service: "example", operation, policy })).rejects.toMatchObject({
      code: "connection_not_allowed",
      kind: "forbidden",
    });
    expect(connections.resolveConnection).not.toHaveBeenCalled();
  },
);

it.each(["action", "proxy", "trigger"] as const)(
  "rechecks the final %s account after credential resolution",
  async (operation) => {
    const connections = {
      getConnectionSummary: async () => account,
      resolveConnection: async (): Promise<ResolvedConnection> => ({
        source: "local",
        summary: { ...account, id: "other" },
      }),
    };
    await expect(resolveExecutionTarget({ connections, service: "example", operation, policy })).rejects.toMatchObject({
      code: "connection_not_allowed",
      kind: "forbidden",
    });
  },
);

it("binds a local credential to the selected service", async () => {
  const credential = {
    authType: "api_key" as const,
    apiKey: "key",
    values: {},
    profile: account.profile,
    metadata: {},
  };
  const target = await resolveExecutionTarget({
    service: "example",
    operation: "trigger",
    policy,
    connections: {
      getConnectionSummary: async () => account,
      resolveConnection: async () => ({ source: "local", summary: account, credential }),
    },
  });
  expect(await target.getCredential("example")).toBe(credential);
  expect(await target.getCredential("other")).toBeUndefined();
});

it.each(["proxy", "trigger"] as const)("rejects the final Marketplace source for %s", async (operation) => {
  await expect(
    resolveExecutionTarget({
      service: "example",
      operation,
      policy,
      connections: {
        getConnectionSummary: async () => account,
        resolveConnection: async () => ({ source: "marketplace", summary: account }),
      },
    }),
  ).rejects.toMatchObject({ kind: "unsupported" });
});

const pinned = { ...account, authType: "oauth2" as const, scope: "tenant" };
const boundPolicy = new ActionPolicyService().createSnapshot(undefined, {
  scope: pinned.scope,
  allowedActions: ["*"],
  blockedActions: [],
  allowedProxies: ["*"],
  allowedConnections: [pinned.id, "also-allowed"],
  expectedAccounts: [{ connectionId: pinned.id, accountId: pinned.profile.accountId }],
});
const verified = {
  authType: "oauth2" as const,
  accessToken: "inert",
  tokenType: "Bearer",
  profile: pinned.profile,
  metadata: { providerAccountVerified: true },
};
const denied = { code: "connection_not_allowed", kind: "forbidden" };

it("rejects missing or substituted pinned summaries before credential resolution", async () => {
  const resolveConnection = vi.fn<() => Promise<ResolvedConnection>>();
  for (const summary of [
    undefined,
    { ...pinned, id: "" },
    { ...pinned, scope: "other" },
    { ...pinned, authType: "no_auth" as const },
    { ...pinned, profile: { ...pinned.profile, accountId: "User" } },
  ]) {
    const connections = { getConnectionSummary: async () => summary, resolveConnection };
    await expect(
      resolveExecutionTarget({ connections, service: pinned.service, operation: "action", policy: boundPolicy }),
    ).rejects.toMatchObject(denied);
  }
  expect(resolveConnection).not.toHaveBeenCalled();
});

it("requires the selected local verified OAuth credential, not just its summary", async () => {
  const resolved: ResolvedConnection[] = [
    { source: "local", summary: pinned },
    { source: "local", summary: pinned, credential: { authType: "no_auth" } },
    { source: "local", summary: pinned, credential: { ...verified, metadata: {} } },
    {
      source: "local",
      summary: pinned,
      credential: { ...verified, profile: { ...pinned.profile, accountId: "other" } },
    },
    { source: "local", summary: { ...pinned, id: "also-allowed" }, credential: verified },
    { source: "local", summary: { ...pinned, authType: "no_auth" }, credential: verified },
    { source: "marketplace", summary: pinned },
    {
      source: "saas",
      summary: { ...pinned, status: "active", comment: null },
      reference: {
        managedProjectId: "m",
        providerConfigId: "p",
        externalUserId: "e",
        connectedAccountId: "c",
        localRequestId: "l",
      },
    },
  ];
  for (const result of resolved) {
    const connections = { getConnectionSummary: async () => pinned, resolveConnection: async () => result };
    await expect(
      resolveExecutionTarget({ connections, service: pinned.service, operation: "action", policy: boundPolicy }),
    ).rejects.toMatchObject(denied);
  }
});

it("preserves other explicit grants and the legacy public action exception on tokens without bindings", async () => {
  const other = { ...account, scope: pinned.scope, id: "also-allowed" };
  expect(boundPolicy.evaluateConnection(other).allowed).toBe(true);
  expect(boundPolicy.evaluateConnection({ ...other, id: "not-granted" }).allowed).toBe(false);
  expect(policy.evaluateActionConnection({ ...account, authType: "no_auth", id: "virtual" }).allowed).toBe(true);
});
