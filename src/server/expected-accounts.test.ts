import type { CustomProvider } from "../provider.ts";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { defineProviderAction, s } from "../provider.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";
import { SqliteRuntimeDatabase } from "./storage/sqlite/runtime-store.ts";

const scope = "tenant";
const service = "fixtureoauth";
const accountId = "First@example.invalid";
const replacement = "second@example.invalid";
const origin = "https://host.example";
const path = "/api/runtime-tokens";
const admin = "fixture-admin";

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "expected-accounts-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  await cp(resolve(import.meta.dirname, "../../catalog/apps/github.json"), join(catalogDir, "github.json"));
  const dispatch = vi.fn();
  const refresh = vi.fn(async () => ({
    accessToken: "fresh-fixture",
    refreshToken: "rotated-fixture",
    tokenType: "Bearer",
    metadata: { expires_in: 3600 },
  }));
  const provider: CustomProvider = {
    definition: {
      service,
      displayName: "Fixture",
      categories: ["Productivity"],
      authTypes: ["oauth2", "api_key"],
      auth: [
        { type: "api_key", label: "Fixture API key" },
        {
          type: "oauth2",
          authorizationUrl: "https://auth.example/authorize",
          tokenUrl: "https://auth.example/token",
          scopes: ["read"],
          requiredScopes: ["read"],
          tokenEndpointAuthMethod: "client_secret_post",
        },
      ],
      actions: [
        defineProviderAction(service, {
          name: "run",
          description: "Record a local invocation.",
          operationType: "read",
          inputSchema: s.object("Input", {}),
          outputSchema: s.object("Output", {}),
        }),
      ],
    },
    load: async () => ({
      oauth: { refreshAccessToken: refresh },
      executors: {
        "fixtureoauth.run": async (_input, context) => {
          const credential = await context.getCredential(service);
          dispatch(credential?.authType === "oauth2" ? credential.profile.accountId : credential?.authType);
          return { ok: true, output: {} };
        },
      },
    }),
  };
  const runtime = await createConnectorRuntime({
    publicOrigin: origin,
    dataDir: root,
    adminToken: admin,
    runtimeToken: "fixture-runtime",
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
    customProviders: [provider],
  });
  onTestFinished(() => runtime.close());
  const db = new SqliteRuntimeDatabase(join(root, "connect.sqlite"));
  onTestFinished(() => db.close());
  async function set(subject: string, { verified = true, expired = false } = {}) {
    const row = await db.connectionStore.set(
      service,
      "default",
      {
        authType: "oauth2",
        accessToken: "inert",
        expiresAt: expired ? new Date(0).toISOString() : undefined,
        refreshToken: expired ? "expired-fixture" : undefined,
        tokenType: "Bearer",
        profile: { accountId: subject, displayName: "Fixture", grantedScopes: [] },
        metadata: { providerAccountVerified: verified },
      },
      scope,
    );
    return row.id;
  }
  const connectionId = await set(accountId);
  const expectedAccounts = [{ connectionId, accountId }];
  const policy = {
    allowedActions: ["fixtureoauth.run"],
    blockedActions: [],
    allowedConnections: [connectionId],
    allowedProxies: [],
  };
  const body = { name: "owner", scope, ...policy, expectedAccounts };
  const call = (method: string, url: string, payload?: unknown, bearer = admin, headers?: Record<string, string>) =>
    runtime.fetch(
      new Request(origin + url, {
        method,
        headers: { "authorization": `Bearer ${bearer}`, "content-type": "application/json", ...headers },
        body: JSON.stringify(payload),
      }),
    );
  async function mint(subject = accountId, allowedConnections = policy.allowedConnections) {
    const response = await call("POST", path, {
      ...body,
      allowedConnections,
      expectedAccounts: [{ connectionId, accountId: subject }],
    });
    expect(response.status).toBe(200);
    return z
      .object({ token: z.string(), record: z.object({ id: z.string() }).passthrough() })
      .parse(await response.json());
  }
  async function mcp(token: string) {
    const client = new Client({ name: "account-test", version: "0.0.0" });
    onTestFinished(() => client.close());
    await client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", origin), {
        fetch: async (input, init) => {
          const request = new Request(input, init);
          request.headers.set("authorization", `Bearer ${token}`);
          return runtime.fetch(request);
        },
      }),
    );
    return async (connectionName?: string) =>
      (
        await client.callTool({
          name: "execute_action",
          arguments: { actionId: "fixtureoauth.run", input: {}, connectionName },
        })
      ).structuredContent;
  }
  return {
    call,
    body,
    expectedAccounts,
    policy,
    mint,
    mcp,
    set,
    dispatch,
    connectionId,
    refresh,
    store: db.connectionStore,
  };
}

it("binds every MCP dispatch, including a warm executor, to the confirmed account", async () => {
  const { mint, mcp, set, dispatch, connectionId } = await fixture();
  const { token } = await mint();
  const execute = await mcp(token);
  expect(await execute()).toMatchObject({ ok: true });
  expect(dispatch).toHaveBeenCalledWith(accountId);
  expect(await set(replacement)).toBe(connectionId);
  for (const name of [undefined, "default"]) {
    const denied = await execute(name);
    expect(denied).toMatchObject({ ok: false, error: { code: "connection_not_allowed" } });
    expect(JSON.stringify(denied)).not.toContain(accountId);
    expect(JSON.stringify(denied)).not.toContain(replacement);
  }
  await set(accountId, { verified: false });
  expect(await execute()).toMatchObject({ ok: false, error: { code: "connection_not_allowed" } });
  expect(dispatch).toHaveBeenCalledTimes(1);
  await set(accountId);
  expect(await execute()).toMatchObject({ ok: true });
  expect(dispatch).toHaveBeenCalledTimes(2);
});

it("keeps a separately granted API key usable without allowing it to replace pinned OAuth", async () => {
  const { store, mint, mcp, dispatch, connectionId } = await fixture();
  const apiKey = {
    authType: "api_key" as const,
    apiKey: "inert",
    values: {},
    profile: { accountId, displayName: "Fixture", grantedScopes: [] },
    metadata: { providerAccountVerified: true },
  };
  const other = await store.set(service, "other", apiKey, scope);
  const { token } = await mint(accountId, [connectionId, other.id]);
  const execute = await mcp(token);
  expect(await execute("other")).toMatchObject({ ok: true });
  expect(dispatch).toHaveBeenCalledWith("api_key");
  expect((await store.set(service, "default", apiKey, scope)).id).toBe(connectionId);
  expect(await execute()).toMatchObject({ ok: false, error: { code: "connection_not_allowed" } });
  expect(dispatch).toHaveBeenCalledTimes(1);
});

it("refreshes an expired scoped SQLite credential but never refreshes a same-ID account switch", async () => {
  const { mint, call, mcp, set, dispatch, refresh, store, connectionId } = await fixture();
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("Unexpected external request");
    }),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const configured = await call("PUT", `/api/oauth/configs/${service}`, {
    clientId: "fixture-client",
    clientSecret: "fixture-secret",
  });
  expect(configured.status).toBe(200);
  const { token } = await mint();
  const execute = await mcp(token);
  expect(await set(accountId, { expired: true })).toBe(connectionId);
  // No filter reads the unique (service, alias) row; an explicit undefined scope reads only unscoped rows.
  expect(await store.get(service, "default")).toMatchObject({ id: connectionId, scope });
  expect(await store.get(service, "default", { scope: undefined })).toBeUndefined();
  expect(await execute()).toMatchObject({ ok: true });
  expect(refresh).toHaveBeenCalledTimes(1);
  expect(dispatch).toHaveBeenCalledWith(accountId);
  expect(await store.getById(connectionId, { scope })).toMatchObject({
    credential: { refreshToken: "rotated-fixture", profile: { accountId } },
  });
  refresh.mockClear();
  dispatch.mockClear();
  expect(await set(replacement, { expired: true })).toBe(connectionId);
  expect(await execute("default")).toMatchObject({ ok: false, error: { code: "connection_not_allowed" } });
  expect(refresh).not.toHaveBeenCalled();
  expect(dispatch).not.toHaveBeenCalled();
  expect(fetch).not.toHaveBeenCalled();
});

it("keeps HTTP idempotency isolated across an account switch without repeating an action", async () => {
  const { mint, call, dispatch, set } = await fixture();
  const first = await mint();
  const action = "/v1/actions/fixtureoauth.run";
  const key = { "idempotency-key": "fixture-operation" };
  expect((await call("POST", action, {}, first.token, key)).status).toBe(200);
  await set(replacement);
  expect((await call("POST", action, {}, first.token)).status).toBe(403);
  const second = await mint(replacement);
  expect((await call("POST", action, {}, second.token, key)).status).toBe(409);
  expect(dispatch).toHaveBeenCalledTimes(1);
  expect((await call("POST", action, {}, second.token)).status).toBe(200);
  expect(dispatch).toHaveBeenLastCalledWith(replacement);
});

it("persists immutable pins through admin policy replacement and rejects orphaned pins", async () => {
  const { mint, call, policy, expectedAccounts, set, mcp, dispatch } = await fixture();
  const { record, token } = await mint();
  expect(record).toMatchObject({ expectedAccounts });
  const url = `${path}/${record.id}`;
  for (const update of [{ expectedAccounts: [] }, { allowedConnections: [] }, { allowedConnections: ["other"] }]) {
    expect((await call("PUT", url, { ...policy, ...update })).status).toBe(400);
  }
  const response = await call("PUT", url, { ...policy, allowedActions: ["fixtureoauth.*"] });
  expect(response.status).toBe(200);
  expect(await response.json()).toMatchObject({ expectedAccounts });
  expect(await (await call("GET", path)).json()).toMatchObject([{ expectedAccounts }]);
  expect((await call("GET", path, undefined, token)).status).not.toBe(200);
  await set(replacement);
  const execute = await mcp(token);
  expect(await execute()).toMatchObject({ ok: false, error: { code: "connection_not_allowed" } });
  expect(dispatch).not.toHaveBeenCalled();
});

it("rejects malformed, ambiguous or unscoped account restrictions without reflecting identities", async () => {
  const { call, body, expectedAccounts, connectionId } = await fixture();
  for (const invalid of [
    { scope: undefined },
    { allowedConnections: [] },
    { allowedConnections: ["other"] },
    { expectedAccounts: null },
    { expectedAccounts: [] },
    { expectedAccounts: {} },
    { expectedAccounts: [...expectedAccounts, ...expectedAccounts] },
    ...["", " ", " name", "name ", 42, "a".repeat(257)].map((value) => ({
      expectedAccounts: [{ connectionId, accountId: value }],
    })),
    { expectedAccounts: [{ connectionId, accountId, extra: true }] },
  ]) {
    const result = await call("POST", path, { ...body, ...invalid });
    expect(result.status).toBe(400);
    expect(await result.text()).not.toContain(accountId);
  }
});
