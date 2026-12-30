import { randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { createConnectorRuntime } from "./connector-runtime.ts";

const expectedHeader = "X-OO-Connector-Expected-Account";
const service = "google_cloud";
const scope = "tenant-a";
const publicOrigin = "https://host.example";
const project = "us-central1-npm.pkg.dev/cloud-lab-1234";
const repository = `https://${project}/private`;
const retained = `https://${project}/retained`;
const resource = "@bound%2fname";
const permission = `download:${service}`;
const readPermission = `read:${service}`;
const name = "projects/cloud-lab-1234/locations/us-central1/repositories/private";
const account = { sub: "cloud-subject", email: "owner@example.invalid", email_verified: true };

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "cloud-download-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  const file = `${service}.json`;
  await cp(resolve(import.meta.dirname, "../../catalog/apps", file), join(catalogDir, file));
  const admin = randomUUID();
  const log = vi.fn();
  const runtime = await createConnectorRuntime({
    dataDir: join(root, "state"),
    publicOrigin,
    logger: { info: log, error: log, warn: log },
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
    expect(request.headers.has(expectedHeader)).toBe(false);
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
    if (request.url === `https://artifactregistry.googleapis.com/v1/${name}`) {
      expect(request.redirect).toBe("manual");
      expect(request.headers.get("accept-encoding")).toBe("identity");
      return Response.json(
        { name, format: "NPM", labels: { internal: "hidden" } },
        { headers: { "x-secret": "hidden" } },
      );
    }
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
  async function configure(garRepositories: string, garReadRepositories?: string, clientId = client.clientId) {
    const extra: Record<string, string> = { garRepositories };
    if (garReadRepositories) extra.garReadRepositories = garReadRepositories;
    const saved = await call(`/api/oauth/configs/${service}`, admin, { ...client, clientId, extra }, "PUT");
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
  function scoped(path: string, token: string, method: string, subject?: string) {
    const headers = new Headers({ authorization: `Bearer ${token}` });
    if (subject !== undefined) headers.set(expectedHeader, subject);
    return runtime.fetch(new Request(publicOrigin + path, { headers, method }));
  }
  const download = (token: string, repo = "private", method = "GET", subject?: string) =>
    scoped(`/v1/download/${service}/${appId}/${project}/${repo}/${resource}`, token, method, subject);
  const proxy = (token: string) =>
    call(`/v1/proxy/${service}`, token, { method: "GET", endpoint: "/v1/projects" }, "POST", appId);
  const read = (token: string, path = name, method = "GET", subject = account.sub) =>
    scoped(`/v1/read/${service}/${appId}/${path}`, token, method, subject);
  const readGrant = () => grant(scope, [appId], [readPermission]);
  return { appId, configure, grant, download, proxy, upstream, downloads, read, readGrant, log, call };
}

it("applies a narrower repository list to the next download without reconnecting", async () => {
  const { grant, download, configure, upstream, downloads } = await fixture();
  const token = await grant();
  const first = await download(token);
  expect(first.status).toBe(200);
  expect(first.headers.get("content-type")).toBe("application/octet-stream");
  expect(first.headers.get("x-oo-connector-content-type")).toBe("application/json");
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
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  expect(response.headers.get("x-oo-connector-content-type")).toBe("application/json");
  expect(response.body).toBeNull();
  expect(upstream).toHaveBeenCalledOnce();
  await configure(retained);
  expect((await download(token, "private", "HEAD")).status).toBe(403);
  expect(upstream).toHaveBeenCalledOnce();
});

it("advertises a GET-only JSON object read, separate from the JSON proxy", async () => {
  const { call } = await fixture();
  const document = await (await call("/openapi.json")).json();
  const route = document.paths["/v1/read/{service}/{connection}/{path}"];
  expect(route).toMatchObject({
    get: { responses: { 200: { content: { "application/json": { schema: { type: "object" } } } } } },
  });
  expect(route.get.parameters).toContainEqual(
    expect.objectContaining({ name: expectedHeader, in: "header", required: true }),
  );
  expect(route).not.toHaveProperty("head");
});

it("requires the current read list and original client even with an unexpired credential", async () => {
  const { configure, read, readGrant, upstream, log, appId } = await fixture();
  const token = await readGrant();
  log.mockClear();
  expect((await read(token)).status).toBe(403);
  await configure(retained, `${retained}\n${repository}`);
  const result = await read(token);
  expect(result.status).toBe(200);
  expect(result.headers.get("content-type")).toBe("application/json");
  expect(result.headers.get("cache-control")).toContain("no-store");
  expect(result.headers.has("x-secret")).toBe(false);
  expect(await result.json()).toEqual({ name, format: "NPM" });
  await configure(repository, retained);
  expect((await read(token)).status).toBe(403);
  await configure(repository, `${repository}\n*`);
  expect((await read(token)).status).toBe(403);
  await configure(repository, repository, "different-client");
  expect((await read(token)).status).toBe(403);
  expect(upstream).toHaveBeenCalledOnce();
  const logs = JSON.stringify(log.mock.calls);
  expect(logs).toContain("/v1/read/:service/:connection/*");
  for (const value of [appId, name, token, "hidden"]) expect(logs).not.toContain(value);
});

it("isolates exact personal reads from downloads, wildcard grants, unrelated scopes and other methods", async () => {
  const { configure, read, readGrant, upstream, appId, grant, download, proxy } = await fixture();
  await configure(repository, repository);
  const token = await readGrant();
  for (const permissions of [[service], [permission], ["*"], ["read:other"]])
    expect((await read(await grant(scope, [appId], permissions))).status).toBe(403);
  expect((await read(await grant(scope, [], [readPermission]))).status).toBe(403);
  expect((await read(await grant("tenant-b", [appId], [readPermission]))).status).toBe(404);
  expect((await download(token)).status).toBe(403);
  expect((await proxy(token)).status).toBe(403);
  for (const method of ["HEAD", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"])
    expect((await read(token, name, method)).ok).toBe(false);
  for (const path of [
    name + "?",
    name + "?alt=media",
    name + "/",
    name + "/packages",
    name + "%2f",
    name.replace("private", "%70rivate"),
    name.replace("private", "other"),
  ])
    expect([400, 403]).toContain((await read(token, path)).status);
  expect(upstream).not.toHaveBeenCalled();
});

it("only returns validated repository metadata, never IAM errors, redirects, or unbounded data", async () => {
  const { configure, read, readGrant, upstream, log } = await fixture();
  await configure(retained, repository.replace("-npm.", "-python."));
  const token = await readGrant();
  const valid = { name, format: "PYTHON" };
  log.mockClear();
  const failures = [
    Response.json({ message: "sensitive" }, { status: 403 }),
    Response.json({ message: "sensitive timeout" }, { status: 504 }),
    Response.redirect("https://other.invalid/sensitive", 307),
    Response.json({ ...valid, name: name + "-other" }),
    Response.json({ ...valid, format: "NPM" }),
    new Response(JSON.stringify(valid)),
    Response.json(valid, { headers: { "content-length": "9000000" } }),
    Response.json(valid, { headers: { "content-length": "1" } }),
    Response.json(valid, { headers: { "content-range": "bytes 0-4/10" } }),
    Response.json({ ...valid, description: "x".repeat(65536) }),
    Response.json(valid, { headers: { "content-encoding": "gzip" } }),
    Response.json(valid, { status: 206 }),
    new Response("{", { headers: { "content-type": "application/json" } }),
  ];
  for (const failure of failures) {
    upstream.mockResolvedValueOnce(failure);
    const response = await read(token);
    expect(response.status).toBe([403, 504].includes(failure.status) ? failure.status : 502);
    expect(response.headers.has("location")).toBe(false);
    expect(await response.text()).toBe("");
  }
  upstream.mockResolvedValueOnce(Response.json(valid));
  expect(await (await read(token)).json()).toEqual(valid);
  expect(upstream).toHaveBeenCalledTimes(failures.length + 1);
  expect(JSON.stringify(log.mock.calls)).not.toContain("sensitive");
});

it("never grants downloads for read-only roots even with a valid download grant", async () => {
  const { configure, grant, download, upstream } = await fixture();
  await configure(retained, repository);
  expect((await download(await grant())).status).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
});

it("requires a confirmed subject on reads and checks any download pin without forwarding or logging it", async () => {
  const { configure, read, download, grant, readGrant, upstream, call, appId, log } = await fixture();
  await configure(repository, repository);
  const token = await readGrant();
  const binary = await grant();
  log.mockClear();
  const previous = "previous-subject";
  expect((await call(`/v1/read/${service}/${appId}/${name}`, token)).status).toBe(403);
  for (const subject of [previous, "", account.email]) {
    expect((await read(token, name, "GET", subject)).status).toBe(403);
    expect((await download(binary, "private", "GET", subject)).status).toBe(403);
  }
  expect(upstream).not.toHaveBeenCalled();
  expect((await read(token)).status).toBe(200);
  const result = await download(binary, "private", "GET", account.sub);
  expect(result.status).toBe(200);
  await result.body?.cancel();
  expect(upstream).toHaveBeenCalledTimes(2);
  const logs = JSON.stringify(log.mock.calls);
  for (const value of [previous, account.sub, account.email]) expect(logs).not.toContain(value);
});
