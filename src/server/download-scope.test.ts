import type { ExecutionContext, ProxyStreamRequest } from "../core/types.ts";
import type { CustomProvider } from "../provider.ts";

import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createConnectorRuntime } from "./connector-runtime.ts";

const service = "customfiles";
const downloadPermissions = [`download:${service}`];
const gitPermissions = [service, `${service}-git`];
const file = "/folder/report.bin?version=2&part=a%2Fb";
const publicOrigin = "https://host.example";

async function fixture() {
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
        async () => {
          throw new Error("Unexpected JSON proxy request");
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
    publicOrigin,
    encryptionKey: "fixture-encryption-key",
    adminToken: "admin-token",
    runtimeToken: "runtime-token",
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
    customProviders: [provider],
  });
  onTestFinished(() => runtime.close());

  function call(path: string, token?: string, method = "GET", body?: unknown) {
    const headers = new Headers();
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
      blockedActions: [],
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

describe("download scope isolation", () => {
  it.each(["GET", "HEAD"])("uses the granted credential for %s until revocation", async (method) => {
    const { alice, grant, call, download, upstream } = await fixture();
    const { token, record } = await grant([alice], downloadPermissions);
    const request = () => call(download(alice), token, method);
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(method === "HEAD" ? "" : "fixture bytes");
    expect(upstream.mock.calls).toEqual([["download", method, file, "fixture-alice"]]);
    upstream.mockClear();
    const revoked = await call(`/api/runtime-tokens/${record.id}`, "admin-token", "DELETE");
    expect(revoked.status).toBe(200);
    expect((await request()).status).toBe(401);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("requires a scoped grant even for an unscoped connection", async () => {
    const { connect, grant, call, download, upstream } = await fixture();
    const id = await connect(undefined, "fixture-unscoped");
    const { token } = await grant([id], downloadPermissions, null);
    expect((await call(download(id))).status).toBe(401);
    expect((await call(download(id), "admin-token")).status).toBe(401);
    for (const bearer of ["runtime-token", token]) {
      expect((await call(download(id), bearer)).status).toBe(403);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it.each(["GET", "HEAD"])(
    "requires an explicit download permission and the exact connection for %s",
    async (method) => {
      const { alice, bob, grant, call, download, upstream } = await fixture();
      for (const permissions of [[], [service], [`${service}-download`], gitPermissions]) {
        const { token } = await grant([alice], permissions);
        expect((await call(download(alice), token, method)).status).toBe(403);
      }
      for (const connections of [[], [bob]]) {
        const { token } = await grant(connections, downloadPermissions);
        expect((await call(download(alice), token, method)).status).toBe(403);
      }
      expect(upstream).not.toHaveBeenCalled();
    },
  );

  it("does not let an explicit connection grant cross tenants", async () => {
    const { alice, bob, grant, call, download, upstream } = await fixture();
    const { token } = await grant([alice, bob], downloadPermissions);
    for (const method of ["GET", "HEAD"]) {
      expect([403, 404]).toContain((await call(download(bob), token, method)).status);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("rejects non-read methods even with full download permissions", async () => {
    const { alice, grant, call, download, upstream } = await fixture();
    const { token } = await grant([alice], downloadPermissions);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "OPTIONS"]) {
      expect([403, 404, 405]).toContain((await call(download(alice), token, method)).status);
    }
    expect(upstream).not.toHaveBeenCalled();
  });

  it("does not accept download permissions on an enabled Git route", async () => {
    const { alice, grant, call, upstream } = await fixture();
    const discovery = "/acme/demo.git/info/refs?service=git-upload-pack";
    const path = `/v1/git/${service}/${alice}${discovery}`;
    const git = await grant([alice], gitPermissions);
    const response = await call(path, git.token);
    expect(response.status).toBe(200);
    await response.text();
    expect(upstream.mock.calls).toEqual([["git", "GET", discovery, "fixture-alice"]]);
    upstream.mockClear();
    const download = await grant([alice], downloadPermissions);
    expect((await call(path, download.token)).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
  });
});
