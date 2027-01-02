import type { ExecutionContext, OAuthCredential } from "../../core/types.ts";

import { expect, it } from "vitest";
import { allowedServers } from "./policy.ts";
import { googleCloudMcpServers } from "./servers.ts";

const cloud: OAuthCredential = {
  authType: "oauth2",
  accessToken: "inert",
  tokenType: "Bearer",
  metadata: { oauthClientId: "dedicated", providerAccountVerified: true },
  verifiedAccount: { subject: "alice", email: "alice@example.invalid" },
  profile: { accountId: "alice", displayName: "Alice", grantedScopes: [] },
};
const server = "logging.googleapis.com";
function configured(mcpTools: string, quotaProject = "project-one"): ExecutionContext {
  return {
    getCredential: async () => cloud,
    oauthClient: { clientId: "dedicated", extra: { mcpTools, quotaProject } },
  };
}

it("keeps grants separate across the full Cloud MCP catalog and rejects a malformed final grant", () => {
  const entries = googleCloudMcpServers.toReversed();
  const lines = entries.map(({ server }) => server);
  const tools = Array.from({ length: 256 }, (_, i) => `read_${i}`);
  for (const tool of tools) lines.push(`${server}\t${tool}`, `${server} ${tool}`);
  for (const [i, entry] of entries.entries()) lines.push(`${entry.server} tool_${i}`);
  const policy = lines.join("\r\n");
  const allowed = allowedServers(configured(policy), cloud);
  expect(allowed.map((entry) => [entry.endpoint, [...entry.tools]])).toEqual(
    entries.map((entry, i) => [entry.endpoint, entry.server === server ? [...tools, `tool_${i}`] : [`tool_${i}`]]),
  );
  expect(() => allowedServers(configured(`${policy}\n${server} *`), cloud)).toThrow(
    expect.objectContaining({ status: 403, message: expect.stringContaining(`line ${lines.length + 1}.`) }),
  );
});

it("limits discovery and dispatch to exact server keys and exact operator tool names", () => {
  expect(
    allowedServers(
      configured(server + " list_log_entries\nrun.googleapis.com\n" + server + " list_log_entries"),
      cloud,
    ),
  ).toMatchObject([
    {
      server,
      endpoint: "https://logging.googleapis.com/mcp",
      tools: new Set(["list_log_entries"]),
      quotaProject: "project-one",
    },
    { server: "run.googleapis.com", tools: new Set() },
  ]);
});
it.each([
  "*",
  server + " *",
  "http://logging.googleapis.com",
  server + ".invalid",
  server + "/mcp",
  server + " read write",
  server + "\nunknown.googleapis.com",
])("rejects unusable policy %j", (mcpTools) => {
  expect(() => allowedServers(configured(mcpTools), cloud)).toThrow();
});
it("cannot switch principals or clients, reuse an unverified grant or inject a quota header", () => {
  for (const credential of [
    { ...cloud, verifiedAccount: undefined },
    { ...cloud, metadata: { ...cloud.metadata, oauthClientId: "other" } },
    { ...cloud, profile: { ...cloud.profile, accountId: "bob" } },
  ])
    expect(() => allowedServers(configured(server), credential)).toThrow();
  expect(() => allowedServers(configured(server, "bad\r\nheader"), cloud)).toThrow();
});

it("distinguishes an empty allowlist from invalid configuration and resolves explicit regional keys", () => {
  expect(allowedServers(configured(""), cloud)).toEqual([]);
  expect(allowedServers(configured("composer.us-central1.rep.googleapis.com list_environments"), cloud)).toMatchObject([
    { endpoint: "https://composer.us-central1.rep.googleapis.com/mcp", tools: new Set(["list_environments"]) },
  ]);
});
