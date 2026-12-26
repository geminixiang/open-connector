import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createConnectorRuntime } from "./connector-runtime.ts";

const service = "google_cloud";
const scope = "tenant-a";
const publicOrigin = "https://host.example";
const project = "us-central1-npm.pkg.dev/cloud-lab-1234";
const repository = `https://${project}/private`;
const retained = `https://${project}/retained`;
const resource = "@bound%2fname";
const permission = `download:${service}`;
const account = { sub: "cloud-subject", email: "owner@example.invalid", email_verified: true };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cloud-download-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  const file = `${service}.json`;
  await cp(resolve(import.meta.dirname, "../../catalog/apps", file), join(catalogDir, file));
  const admin = randomUUID();
  const runtime = await createConnectorRuntime({
    dataDir: join(root, "state"),
    publicOrigin,
    encryptionKey: randomUUID(),
    adminToken: admin,
    runtimeToken: randomUUID(),
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
  });
  onTestFinished(() => runtime.close());
  const access = randomUUID();
  const downloads: string[] = [];
  const upstream = vi.fn<typeof fetch>(async (input, init) => {
    const request = new Request(input, init);
    if (request.url === "https://oauth2.googleapis.com/token") {
      expect(request.method).toBe("POST");
      expect(new URLSearchParams(await request.text()).get("grant_type")).toBe("authorization_code");
      return Response.json({ access_token: access, refresh_token: randomUUID(), expires_in: 3600 });
    }
    if (request.method === "HEAD") {
      expect(request.url).toBe(`${repository}/${resource}`);
      expect(request.headers.get("authorization")).toBe(`Bearer ${access}`);
      return new Response(null, { headers: { "content-type": "application/json", "content-length": "123" } });
    }
    expect(request.method).toBe("GET");
    expect(request.headers.get("authorization")).toBe(`Bearer ${access}`);
    if (request.url === "https://openidconnect.googleapis.com/v1/userinfo") return Response.json(account);
    downloads.push(request.url);
    return Response.json({ name: "@bound/name" });
  });
  vi.stubGlobal("fetch", upstream);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  function call(path: string, bearer: string = admin, body?: unknown, method = body ? "POST" : "GET", id?: string) {
    const headers = new Headers({ "content-type": "application/json", "authorization": `Bearer ${bearer}` });
    if (id) headers.set("x-oo-connector-app-id", id);
    return runtime.fetch(new Request(publicOrigin + path, { method, headers, body: JSON.stringify(body) }));
  }
  const client = { clientId: "cloud-client", clientSecret: randomUUID() };
  async function configure(garRepositories: string) {
    const extra = { garRepositories };
    const saved = await call(`/api/oauth/configs/${service}`, admin, { ...client, extra }, "PUT");
    expect(saved.status).toBe(200);
    const listed = await call("/api/oauth/configs");
    expect(await listed.json()).toMatchObject([{ service, extra }]);
  }
  await configure(`${repository}\n${retained}`);
  const start = await call(`/v1/connections/${service}/connect`, admin, { scope });
  const { data } = z
    .object({ data: z.object({ stateHandle: z.string(), connectionRequestId: z.string() }) })
    .parse(await start.json());
  const callback = await runtime.fetch(
    new Request(`${publicOrigin}/oauth/callback?state=${encodeURIComponent(data.stateHandle)}&code=fixture`),
  );
  await callback.body?.cancel();
  expect(callback.ok).toBe(true);
  const poll = await call(`/v1/connection-requests/${data.connectionRequestId}`);
  const {
    data: { appId },
  } = z.object({ data: z.object({ status: z.literal("connected"), appId: z.string() }) }).parse(await poll.json());
  const detail = await call(`/v1/connections/by-id/${appId}`);
  expect(await detail.json()).toMatchObject({
    data: { id: appId, service, scope, status: "active", providerAccountId: account.sub, verifiedEmail: account.email },
  });
  expect(upstream).toHaveBeenCalledTimes(2);
  upstream.mockClear();
  async function grant(tenant = scope, allowedConnections = [appId], allowedProxies = [permission]) {
    const response = await call("/api/runtime-tokens", admin, {
      name: "cloud download",
      scope: tenant,
      allowedConnections,
      allowedProxies,
      blockedActions: ["*"],
      allowConnect: false,
    });
    expect(response.status).toBe(200);
    return z.object({ token: z.string() }).parse(await response.json()).token;
  }
  const download = (token: string, repo = "private", method = "GET") =>
    call(`/v1/download/${service}/${appId}/${project}/${repo}/${resource}`, token, undefined, method);
  const proxy = (token: string) =>
    call(`/v1/proxy/${service}`, token, { method: "GET", endpoint: "/v1/projects" }, "POST", appId);
  return { appId, configure, grant, download, proxy, upstream, downloads };
}

it("applies a narrower repository list to the next download without reconnecting", async () => {
  const { grant, download, configure, upstream, downloads } = await fixture();
  const token = await grant();
  const first = await download(token);
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toBe("application/octet-stream");
  expect(await first.json()).toEqual({ name: "@bound/name" });
  expect(upstream).toHaveBeenCalledOnce();
  await configure(retained);
  expect((await download(token)).status).toBe(403);
  expect(upstream).toHaveBeenCalledOnce();
  const allowed = await download(token, "retained");
  expect(allowed.status).toBe(200);
  expect(await allowed.json()).toEqual({ name: "@bound/name" });
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(downloads).toEqual([`${repository}/${resource}`, `${retained}/${resource}`]);
});

it("requires both the connection ID and download permission within the owner's scope", async () => {
  const { grant, download, upstream, appId } = await fixture();
  expect((await download(await grant(scope, []))).status).toBe(403);
  expect((await download(await grant(scope, [appId], [service]))).status).toBe(403);
  expect((await download(await grant("tenant-b"))).status).toBe(404);
  expect(upstream).not.toHaveBeenCalled();
});

it("rejects JSON proxy requests even with an explicit proxy grant", async () => {
  const { grant, proxy, upstream, appId } = await fixture();
  expect((await proxy(await grant())).status).toBe(403);
  expect((await proxy(await grant(scope, [appId], [service]))).status).toBe(400);
  expect(upstream).not.toHaveBeenCalled();
});

it("dispatches HEAD as HEAD with no body and rechecks the operator list before every request", async () => {
  const { grant, download, configure, upstream } = await fixture();
  const token = await grant();
  const response = await download(token, "private", "HEAD");
  expect(response.status).toBe(200);
  expect(response.headers.get("content-length")).toBe("123");
  expect(response.body).toBeNull();
  expect(upstream).toHaveBeenCalledOnce();
  await configure(retained);
  expect((await download(token, "private", "HEAD")).status).toBe(403);
  expect(upstream).toHaveBeenCalledOnce();
});
