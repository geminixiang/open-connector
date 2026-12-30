import type { CatalogStore } from "../../catalog-store.ts";
import type { ConnectionService } from "../../connection-service.ts";
import type { RuntimeExecutionOptions } from "../../core/runtime-execution.ts";
import type { OAuthClientConfigService } from "../../oauth/oauth-client-config-service.ts";
import type { IProviderLoader } from "../../providers/provider-loader.ts";
import type { PolicySnapshotProvider } from "./policy-snapshot.ts";

import { Hono } from "hono";
import { ConnectionError } from "../../connection-error.ts";
import { ExecutionError } from "../../core/execution-error.ts";
import { withRuntimeExecution } from "../../core/runtime-execution.ts";
import { resolveExecutionTarget } from "../../execution-target.ts";
import { ProviderDispatchRequestError, ProviderRequestError } from "../../providers/provider-runtime.ts";
import { trackTransfer } from "../response-lifecycle.ts";
import { readRuntimeGrant } from "./auth.ts";

interface DownloadOptions extends RuntimeExecutionOptions {
  catalog: CatalogStore;
  connections: ConnectionService;
  providerLoader: IProviderLoader;
  oauthClientConfigs: OAuthClientConfigService;
}

export function createDownloadRoutes(options: DownloadOptions, getPolicy: PolicySnapshotProvider): Hono {
  const app = new Hono();
  for (const kind of ["download", "read"] as const) {
    app.get(`/${kind}/:service/:connection/*`, async (c) => {
      const { service, connection: connectionId } = c.req.param();
      if (!service || !connectionId) return c.body(null, 404);
      const grant = readRuntimeGrant(c);
      if (!grant?.allowedConnections?.includes(connectionId)) return c.body(null, 403);
      const policy = await getPolicy(c);
      if (!policy.allowsScopedProxy(kind, service)) return c.body(null, 403);
      const provider = options.catalog.providers.find((p) => p.service === service);
      if (!provider) return c.body(null, 404);
      const proxy = await options.providerLoader.loadProxyExecutor(service);
      const prepare = kind === "read" ? proxy?.prepareRead : proxy?.prepareDownload;
      if (!prepare) return c.body(null, 404);
      // Hono routes HEAD through GET but preserves the original Request method.
      const { method, url, body, signal } = c.req.raw;
      if (kind === "read" && (method !== "GET" || url.includes("?") || url.includes("#"))) return c.body(null, 400);
      if (body || c.req.header("transfer-encoding") !== undefined || (c.req.header("content-length") ?? "0") !== "0") {
        return c.body(null, 400);
      }
      const headers = new Headers();
      for (const name of ["range", "if-none-match", "if-modified-since"]) {
        const value = c.req.header(name);
        if (value !== undefined) headers.set(name, value);
      }
      const prefix = `/v1/${kind}/${service}/${encodeURIComponent(connectionId)}/`;
      const parsed = new URL(url);
      if (!parsed.pathname.startsWith(prefix) || parsed.pathname === prefix) return c.body(null, 400);
      const oauthClient = provider.auth.some((auth) => auth.type === "oauth2" && auth.clientConfigFields?.length)
        ? await options.oauthClientConfigs.getSummary(service)
        : undefined;
      const transfer = prepare({
        expectedAccount: c.req.header("X-OO-Connector-Expected-Account"),
        oauthClientExtra: oauthClient?.extra,
        oauthClientId: oauthClient?.clientId ?? undefined,
        method,
        body,
        signal,
        headers,
        path: parsed.pathname.slice(prefix.length - 1) + parsed.search,
      });
      if (typeof transfer === "number") return c.body(null, transfer);
      if (signal.aborted) return c.body(null, 400);
      try {
        return await withRuntimeExecution(options, { operation: "proxy", service, connectionId }, async () => {
          if (!(await options.connections.getConnectionSummary(service, undefined, connectionId, policy.within)))
            return c.body(null, 404);
          const selected = await resolveExecutionTarget({
            connections: options.connections,
            service,
            connectionId,
            policy,
            operation: "proxy",
            signal,
          });
          if (selected.kind !== "local") return c.body(null, 501);
          const response = await transfer.send({ getCredential: selected.getCredential, signal });
          if (kind === "read") return Response.json(response, { headers: { "x-content-type-options": "nosniff" } });
          if (!(response instanceof Response)) return c.body(null, 502);
          return trackTransfer(await downloadResponse(response, method, service));
        });
      } catch (error) {
        if (error instanceof ProviderDispatchRequestError) throw error;
        if (signal.aborted) return c.body(null, 400);
        if (
          error instanceof ProviderRequestError &&
          Number.isInteger(error.status) &&
          error.status >= 400 &&
          (error.status < 500 || (kind === "read" && error.status === 504))
        )
          return new Response(null, { status: error.status });
        if (
          (error instanceof ConnectionError && error.code === "connection_not_found") ||
          (error instanceof ExecutionError && error.kind === "not_found")
        )
          return c.body(null, 404);
        if (
          error instanceof ExecutionError &&
          (error.code === "oauth_reauth_required" || error.code === "oauth_token_expired")
        )
          return c.body(null, 401);
        if (error instanceof ExecutionError && error.kind === "forbidden") return c.body(null, 403);
        if (error instanceof ExecutionError && error.code === "proxy_not_supported") return c.body(null, 501);
        return c.body(null, 502);
      }
    });
  }
  return app;
}

async function downloadResponse(response: Response, method: string, service: string): Promise<Response> {
  const { status, body } = response;
  if (response.headers.has("content-encoding") || ![200, 206, 304].includes(status)) {
    await body?.cancel().catch(() => undefined);
    const range = response.headers.get("content-range");
    if (status === 416 && range && /^bytes \*\/\d+$/.test(range))
      return new Response(null, { status, headers: { "content-range": range } });
    return new Response(null, { status: status >= 400 && status <= 599 ? status : 502 });
  }
  const headers = new Headers({
    "content-type": "application/octet-stream",
    "x-content-type-options": "nosniff",
    "cache-control": "private, no-store",
  });
  const mediaType = response.headers.get("content-type");
  if (service === "google_cloud" && mediaType) headers.set("x-oo-connector-content-type", mediaType);
  for (const name of ["content-length", "content-range", "etag", "last-modified", "accept-ranges"]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (method === "HEAD") await body?.cancel().catch(() => undefined);
  return new Response(method === "HEAD" ? null : body, { status, headers });
}
