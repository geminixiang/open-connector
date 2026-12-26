import type { VerifiedAccount } from "../core/types.ts";
import type { CustomProvider } from "../provider.ts";

import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { s } from "../core/json-schema.ts";
import { defineProviderAction } from "../core/provider-definition.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";

const service = "google_cloud";
const scope = "tenant-a";
const publicOrigin = "https://host.example";
const admin = "fixture-admin";
const account = { subject: "cloud-subject", email: "private@example.invalid" };
const read = defineProviderAction(service, {
  name: "read",
  description: "Read a fixture.",
  operationType: "read",
  inputSchema: s.object("Input", {}),
  outputSchema: s.object("Output", {}),
});

function cloudProvider(verifiedAccount?: VerifiedAccount): CustomProvider {
  return {
    definition: {
      service,
      displayName: "Cloud fixture",
      categories: ["Developer Tools"],
      authTypes: ["oauth2"],
      auth: [
        {
          type: "oauth2",
          authorizationUrl: "https://auth.example/authorize",
          tokenUrl: "https://auth.example/token",
          scopes: ["openid"],
          tokenEndpointAuthMethod: "client_secret_post",
        },
      ],
      actions: [read],
    },
    load: async () => ({
      executors: { [read.id]: async () => ({ ok: true, output: {} }) },
      credentialValidators: {
        oauth2: async () => ({
          profile: { accountId: account.subject, displayName: "Cloud account" },
          verifiedAccount,
        }),
      },
    }),
  };
}

function expectPrivate(value: unknown) {
  const serialized = JSON.stringify(value);
  expect(serialized).not.toContain(account.email);
  expect(serialized).not.toMatch(/verifiedEmail|verifiedAccount/);
}

async function connect(proof?: VerifiedAccount, metadata: Record<string, unknown> = {}) {
  const root = await mkdtemp(join(tmpdir(), "verified-account-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  const runtime = await createConnectorRuntime({
    publicOrigin,
    adminToken: admin,
    runtimeToken: "fixture-runtime",
    encryptionKey: "fixture-encryption-key",
    dataDir: join(root, "state"),
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
    customProviders: [cloudProvider(proof)],
  });
  onTestFinished(() => runtime.close());
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ access_token: "fixture-access", ...metadata })),
  );
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  async function call(path: string, bearer = admin, body?: unknown, method = body ? "POST" : "GET") {
    const response = await runtime.fetch(
      new Request(publicOrigin + path, {
        method,
        headers: {
          "authorization": `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(200);
    return response;
  }
  await call(
    `/api/oauth/configs/${service}`,
    admin,
    { clientId: "fixture-client", clientSecret: "fixture-secret" },
    "PUT",
  );
  const start = await call(`/v1/connections/${service}/connect`, admin, { scope });
  const { data } = z
    .object({ data: z.object({ stateHandle: z.string(), connectionRequestId: z.string() }) })
    .parse(await start.json());
  const response = await runtime.fetch(
    new Request(`${publicOrigin}/oauth/callback?state=${encodeURIComponent(data.stateHandle)}&code=fixture`),
  );
  await response.body?.cancel();
  const poll = await (await call(`/v1/connection-requests/${data.connectionRequestId}`)).json();
  expectPrivate(poll);
  return { runtime, call, poll };
}

it("reveals the verified email only to an admin bearer reading the connection by ID", async () => {
  const { runtime, call, poll } = await connect(account);
  const {
    data: { appId },
  } = z.object({ data: z.object({ status: z.literal("connected"), appId: z.string() }) }).parse(poll);
  const path = `/v1/connections/by-id/${appId}`;
  const detail = await call(path);
  expect(detail.headers.get("cache-control")).toContain("no-store");
  const { data } = z
    .object({
      data: z.object({
        alias: z.string(),
        providerAccountId: z.literal(account.subject),
        verifiedEmail: z.literal(account.email),
      }),
    })
    .parse(await detail.json());
  const grant = await call("/api/runtime-tokens", admin, {
    name: "tenant",
    scope,
    allowConnect: true,
    allowedConnections: [appId],
  });
  const { token } = z.object({ token: z.string() }).parse(await grant.json());
  const global = await runtime.fetch(
    new Request(publicOrigin + path, { headers: { authorization: "Bearer fixture-runtime" } }),
  );
  expect([401, 403, 404]).toContain(global.status);
  expectPrivate(await global.text());
  const scoped = await (await call(path, token)).json();
  expect(scoped).toMatchObject({ data: { id: appId, providerAccountId: account.subject } });
  expectPrivate(scoped);
  for (const [route, bearer] of [
    ["/v1/connections", admin],
    ["/v1/connections", token],
    ["/v1/apps", token],
  ]) {
    const list = await (await call(route, bearer)).json();
    expect(list).toMatchObject({ data: [{ id: appId, providerAccountId: account.subject }] });
    expectPrivate(list);
  }
  const client = new Client({ name: "verified-account-test", version: "0.0.0" });
  onTestFinished(() => client.close());
  await client.connect(
    new StreamableHTTPClientTransport(new URL("/mcp", publicOrigin), {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        request.headers.set("authorization", `Bearer ${token}`);
        return runtime.fetch(request);
      },
    }),
  );
  const apps = await client.callTool({ name: "list_apps", arguments: {} });
  expect(apps.structuredContent).toMatchObject({ ok: true, data: [{ service }] });
  expectPrivate(apps);
  const connections = await client.callTool({ name: "list_connections", arguments: { service } });
  expect(connections.structuredContent).toMatchObject({
    ok: true,
    data: [{ connectionName: data.alias, accountLabel: "Cloud account" }],
  });
  expectPrivate(connections);
});

it.each([
  { reason: "an invalid email", proof: { ...account, email: "bad address" }, metadata: {} },
  { reason: "missing proof", proof: undefined, metadata: {} },
  { reason: "a different subject", proof: { ...account, subject: "another-subject" }, metadata: {} },
  {
    reason: "forged token metadata",
    proof: undefined,
    metadata: {
      verifiedAccount: account,
      verifiedEmail: account.email,
      currentAccount: { sub: account.subject, email: account.email, email_verified: true },
    },
  },
])("does not activate a Cloud connection with $reason", async ({ proof, metadata }) => {
  const { call, poll } = await connect(proof, metadata);
  expect(poll).toMatchObject({ data: { status: "failed" } });
  expect(await (await call("/v1/connections")).json()).toMatchObject({ data: [] });
});
