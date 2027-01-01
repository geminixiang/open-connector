import { expect, it, vi } from "vitest";
import { ActionPolicySnapshot } from "../../core/action-policy.ts";
import { resolveExecutionTarget } from "../../execution-target.ts";

const rules = { allowedActions: [], blockedActions: [], allowedProxies: [], blockedProxies: [] };
const service = "google_cloud_mcp";
it("refuses a grant without the exact account pin before resolving or refreshing", async () => {
  const resolveConnection = vi.fn();
  const getConnectionSummary = vi
    .fn()
    .mockResolvedValue({ id: "local", service, scope: "tenant", authType: "oauth2", profile: { accountId: "alice" } });
  for (const expectedAccounts of [[], [{ connectionId: "sibling", accountId: "alice" }]]) {
    const policy = new ActionPolicySnapshot(rules, rules, {
      ...rules,
      allowedConnections: ["local", "sibling"],
      scope: "tenant",
      expectedAccounts,
    });
    await expect(
      resolveExecutionTarget({
        connections: { resolveConnection, getConnectionSummary },
        service,
        operation: "action",
        policy,
      }),
    ).rejects.toMatchObject({ code: "connection_not_allowed" });
  }
  expect(resolveConnection).not.toHaveBeenCalled();
});
