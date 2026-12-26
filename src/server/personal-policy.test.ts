import type { ExecutionContext, ProxyStreamRequest, ProxyRequestInput } from "../core/types.ts";
import type { CustomProvider } from "../provider.ts";

import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createConnectorRuntime } from "./connector-runtime.ts";

const service = "customfiles";
const downloadPermissions = [service, `download:${service}`];
const gitPermissions = [service, `${service}-git`];
const file = "/folder/report.bin?version=2&part=a%2Fb";
const publicOrigin = "https://host.example";

type Rules = { allowedProxies?: string[]; blockedProxies?: string[] };

async function fixture(actionPolicy: Rules = {}) {
  const root = await mkdtemp(join(tmpdir(), "stream-acl-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  await cp(resolve(import.meta.dirname, "../../catalog/apps/github.json"), join(catalogDir, "github.json"));
  const upstream = vi.fn();
  function prepare(transport: "download" | "git", request: ProxyStreamRequest) {
    return {
      access: "read" as const,
      async send(context: ExecutionContext) {
        const credential = await context.getCredential(service);
        upstream(transport, request.method, request.path, credential?.authType === "api_key" && credential.apiKey);
        return new Response(request.method === "HEAD" ? null : "fixture bytes");
      },
    };
  }
  const provider: CustomProvider = {
    definition: {
      service,
      displayName: "Custom Files",
      categories: ["Productivity"],
      authTypes: ["api_key"],
      auth: [{ type: "api_key", label: "API Key" }],
      actions: [],
    },
    load: async () => ({
      credentialValidators: { apiKey: async () => undefined },
      executors: {},
      proxy: Object.assign(
        async (input: ProxyRequestInput, context: ExecutionContext) => {
          const credential = await context.getCredential(service);
          upstream("json", input.method, input.endpoint, credential?.authType === "api_key" && credential.apiKey);
          return { ok: true as const, response: { status: 200, headers: {}, data: { accepted: true } } };
        },
        {
          prepareDownload: (request: ProxyStreamRequest) => prepare("download", request),
          prepareStream: (request: ProxyStreamRequest) => prepare("git", request),
        },
      ),
    }),
  };
  const runtime = await createConnectorRuntime({
    dataDir: join(root, "state"),
    actionPolicy,
    publicOrigin,
    encryptionKey: "fixture-encryption-key",
    adminToken: "admin-token",
    runtimeToken: "runtime-token",
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
    customProviders: [provider],
  });
  onTestFinished(() => runtime.close());

  function call(path: string, token?: string, method = "GET", body?: unknown, id?: string) {
    const headers = new Headers();
    if (id) headers.set("x-oo-connector-app-id", id);
    if (token) headers.set("authorization", `Bearer ${token}`);
    if (body) headers.set("content-type", "application/json");
    return runtime.fetch(new Request(publicOrigin + path, { method, headers, body: JSON.stringify(body) }));
  }
  async function connect(scope: string | undefined, apiKey: string): Promise<string> {
    const response = await call(`/v1/connections/${service}/connect/api-key`, "admin-token", "POST", { scope, apiKey });
    expect(response.status).toBe(200);
    return (await response.json()).data.id;
  }
  async function grant(
    allowedConnections: string[],
    allowedProxies: string[],
    scope: string | null = "alice",
  ): Promise<{ token: string; record: { id: string } }> {
    const response = await call("/api/runtime-tokens", "admin-token", "POST", {
      name: "download test",
      scope: scope ?? undefined,
      allowedActions: [],
      blockedActions: ["*"],
      allowedConnections,
      allowedProxies,
    });
    expect(response.status).toBe(200);
    return response.json();
  }
  const alice = await connect("alice", "fixture-alice");
  const bob = await connect("bob", "fixture-bob");
  const download = (id: string) => `/v1/download/${service}/${id}${file}`;
  return { alice, bob, connect, grant, call, download, upstream };
}

const personal = [`download:${service}`];
const discovery = "/acme/demo.git/info/refs?service=git-upload-pack";

describe("independent personal download policy", () => {
  it.each([
    { permissions: downloadPermissions, accepted: ["download", "json"] },
    { permissions: gitPermissions, accepted: ["git", "json"] },
    { permissions: [service], accepted: ["json"] },
    { permissions: [`${service}-git`], accepted: [] },
    { permissions: [`${service}-download`], accepted: [] },
    { permissions: [service, `${service}-download`], accepted: ["json"] },
    { permissions: ["*"], accepted: ["json"] },
    { permissions: ["download:other"], accepted: [] },
    { permissions: personal, accepted: ["download"] },
  ])("$permissions permits only $accepted", async ({ permissions, accepted }) => {
    const { alice, grant, call, download, upstream } = await fixture();
    const { token } = await grant([alice], permissions);
    const json = await call(`/v1/proxy/${service}`, token, "POST", { method: "DELETE", endpoint: "/item" }, alice);
    const git = await call(`/v1/git/${service}/${alice}${discovery}`, token);
    const binary = await call(download(alice), token);
    for (const [kind, reply] of [
      ["json", json],
      ["git", git],
      ["download", binary],
    ] as const) {
      await reply.text();
      expect(reply.status, kind).toBe(accepted.includes(kind) ? 200 : 403);
    }
    expect(upstream.mock.calls.map(([kind]) => kind).sort()).toEqual(accepted);
    if (accepted.includes("json")) expect(upstream).toHaveBeenCalledWith("json", "DELETE", "/item", "fixture-alice");
    if (accepted.includes("download")) expect(upstream).toHaveBeenCalledWith("download", "GET", file, "fixture-alice");
  });

  for (const layer of ["deployment", "runtime"]) {
    it.each([
      { rules: { allowedProxies: downloadPermissions }, status: 200 },
      { rules: { allowedProxies: ["*"] }, status: 200 },
      { rules: { allowedProxies: [service] }, status: 403 },
      { rules: { allowedProxies: [`download:${service}`] }, status: 403 },
      { rules: { blockedProxies: [service] }, status: 403 },
      { rules: { blockedProxies: [`download:${service}`] }, status: 403 },
      { rules: { allowedProxies: ["*"], blockedProxies: ["*"] }, status: 403 },
    ])(`${layer} $rules yields $status`, async ({ rules, status }) => {
      const { alice, grant, call, download, upstream } = await fixture(
        layer === "deployment" ? rules : { allowedProxies: downloadPermissions },
      );
      if (layer === "runtime") {
        const result = await call("/api/runtime-policy", "admin-token", "PUT", {
          allowedActions: [],
          blockedActions: [],
          allowedProxies: [],
          blockedProxies: [],
          ...rules,
        });
        expect(result.status).toBe(200);
      }
      const { token } = await grant([alice], personal);
      const reply = await call(download(alice), token, "HEAD");
      expect(reply.status).toBe(status);
      expect(upstream).toHaveBeenCalledTimes(status === 200 ? 1 : 0);
    });
  }

  it("keeps scope, ID, method and revocation checks for a personal grant", async () => {
    const { alice, bob, grant, call, download, upstream } = await fixture();
    const unscoped = await grant([alice], personal, null);
    expect((await call(download(alice), unscoped.token)).status).toBe(403);
    for (const ids of [[], [bob]]) {
      const { token } = await grant(ids, personal);
      expect((await call(download(alice), token)).status).toBe(403);
    }
    const { token, record } = await grant([alice, bob], personal);
    expect([403, 404]).toContain((await call(download(bob), token)).status);
    expect([403, 404, 405]).toContain((await call(download(alice), token, "POST")).status);
    expect(upstream).not.toHaveBeenCalled();
    const ok = await call(download(alice), token);
    expect(ok.status).toBe(200);
    await ok.text();
    upstream.mockClear();
    expect((await call(`/api/runtime-tokens/${record.id}`, "admin-token", "DELETE")).status).toBe(200);
    expect((await call(download(alice), token)).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });
});
