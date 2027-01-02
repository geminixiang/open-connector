import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";
import { z } from "zod";
import { cloudPlatformScope } from "../providers/google_cloud_mcp/actions.ts";
import { createConnectorRuntime } from "./connector-runtime.ts";

const service = "google_cloud_mcp";
const origin = "https://host.example";
const scope = "owner";
const admin = "fixture-admin";

it("requires a pinned grant after the real OAuth callback and honors a live change of enabled servers", async () => {
  const dataDir = await mkdtemp(join(tmpdir(), "cloud-mcp-login-"));
  onTestFinished(() => rm(dataDir, { recursive: true, force: true }));
  const catalogDir = join(dataDir, "catalog");
  await mkdir(catalogDir);
  await cp(resolve(import.meta.dirname, `../../catalog/apps/${service}.json`), join(catalogDir, `${service}.json`));
  const runtime = await createConnectorRuntime({
    publicOrigin: origin,
    adminToken: admin,
    runtimeToken: "fixture-runtime",
    dataDir,
    assets: { catalogDir, migrationDirectory: resolve(import.meta.dirname, "../../migrations") },
  });
  onTestFinished(() => runtime.close());
  const upstream = vi.fn(async (url: URL | string) => {
    if (String(url) === "https://oauth2.googleapis.com/token")
      return Response.json({
        access_token: "fixture-access",
        refresh_token: "fixture-refresh",
        scope: "openid email " + cloudPlatformScope,
      });
    if (String(url) === "https://openidconnect.googleapis.com/v1/userinfo")
      return Response.json({ sub: "alice", email: "alice@example.invalid", email_verified: true });
    throw Error("unplanned upstream");
  });
  vi.stubGlobal("fetch", upstream);
  onTestFinished(() => {
    vi.unstubAllGlobals();
  });
  const request = (path: string, body?: unknown, bearer = admin, method = body ? "POST" : "GET") =>
    runtime.fetch(
      new Request(origin + path, {
        method,
        headers: { "authorization": "Bearer " + bearer, "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
  async function configure(mcpTools: string) {
    const res = await request(
      "/api/oauth/configs/" + service,
      { clientId: "dedicated", clientSecret: "fixture-client", extra: { mcpTools } },
      admin,
      "PUT",
    );
    expect(res.status).toBe(200);
    await res.body?.cancel();
  }
  await configure("logging.googleapis.com");
  for (const extra of [
    [],
    "not-an-object",
    { mcpTools: ["logging.googleapis.com"] },
    { quotaProject: 42 },
    { mcpTools: null },
    { mcpTools: "logging.googleapis.com\nmisspelled.invalid list_logs" },
    { mcpTools: "logging.googleapis.com *" },
    { mcpTools: "run.googleapis.com", quotaProject: "invalid project" },
  ]) {
    const rejected = await request("/api/oauth/configs/" + service, { clientId: "dedicated", extra }, admin, "PUT");
    expect(rejected.status).toBe(400);
    expect(await rejected.text()).not.toMatch(/misspelled|invalid project/);
    const configs = await request("/api/oauth/configs?service=" + service);
    expect(await configs.json()).toMatchObject([{ extra: { mcpTools: "logging.googleapis.com" } }]);
  }
  const start = await request("/v1/connections/" + service + "/connect", { scope });
  const { data } = z
    .object({
      data: z.object({ stateHandle: z.string(), connectionRequestId: z.string(), authorizationUrl: z.string() }),
    })
    .parse(await start.json());
  expect(new URL(data.authorizationUrl).searchParams.get("scope")?.split(" ")).toContain(cloudPlatformScope);
  const callback = await runtime.fetch(
    new Request(origin + "/oauth/callback?code=test&state=" + encodeURIComponent(data.stateHandle)),
  );
  await callback.body?.cancel();
  const poll = await request("/v1/connection-requests/" + data.connectionRequestId);
  const {
    data: { appId },
  } = z.object({ data: z.object({ status: z.literal("connected"), appId: z.string() }) }).parse(await poll.json());
  const detail = await request("/v1/connections/by-id/" + appId);
  expect(await detail.json()).toMatchObject({
    data: { providerAccountId: "alice", verifiedEmail: "alice@example.invalid" },
  });
  async function mint(pinned: boolean) {
    const grant = await request("/api/runtime-tokens", {
      name: "owner",
      scope,
      allowedConnections: [appId],
      expectedAccounts: pinned ? [{ connectionId: appId, accountId: "alice" }] : undefined,
    });
    return z.object({ token: z.string() }).parse(await grant.json()).token;
  }
  const list = (token: string) =>
    runtime.fetch(
      new Request(origin + "/v1/actions/" + service + ".list_servers", {
        method: "POST",
        headers: {
          "x-oo-connector-app-id": appId,
          "authorization": "Bearer " + token,
          "content-type": "application/json",
        },
        body: "{}",
      }),
    );
  expect((await list(await mint(false))).status).toBe(403);
  const pinned = await mint(true);
  const first = await list(pinned);
  expect(first.status).toBe(200);
  expect(await first.text()).toContain("logging.googleapis.com");
  await configure("run.googleapis.com");
  const next = await list(pinned);
  expect(await next.text()).toContain("run.googleapis.com");
  expect(upstream).toHaveBeenCalledTimes(2);
});
