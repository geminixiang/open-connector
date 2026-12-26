import type { IConnectServerOptions } from "../connect-server.ts";
import type { PolicySnapshotProvider } from "./policy-snapshot.ts";

import { Hono } from "hono";
import { ConnectionError } from "../../connection-error.ts";
import { ExecutionError } from "../../core/execution-error.ts";
import { withRuntimeExecution } from "../../core/runtime-execution.ts";
import { resolveExecutionTarget } from "../../execution-target.ts";
import { ProviderDispatchRequestError, ProviderRequestError } from "../../providers/provider-runtime.ts";
import { trackTransfer } from "../response-lifecycle.ts";
import { readRuntimeGrant } from "./auth.ts";
interface StreamOptions extends Pick<
  IConnectServerOptions,
  | "catalog"
  | "oauthClientConfigs"
  | "connections"
  | "providerLoader"
  | "providerHttpDispatch"
  | "network"
  | "publicOrigin"
> {}
export function createStreamRoutes(options: StreamOptions, getPolicy: PolicySnapshotProvider): Hono {
  const app = new Hono();
  const mount = new URL(options.publicOrigin).pathname.replace(/\/+$/, "");
  const routes = [
    ["git", "GET", "/git/:service/:connection/:owner/:repo/info/refs"],
    ["git", "POST", "/git/:service/:connection/:owner/:repo/git-upload-pack"],
    ["git", "POST", "/git/:service/:connection/:owner/:repo/git-receive-pack"],
    ["download", "GET", "/download/:service/:connection/*"],
  ] as const;
  for (const [kind, methodName, pattern] of routes) {
    app.on(methodName, pattern, async (c) => {
      const { service, connection: connectionId } = c.req.param();
      if (!service || !connectionId) return c.body(null, 404);
      const permission = `${service}-${kind}`;
      const grant = readRuntimeGrant(c);
      if (!grant || (kind === "git" && !grant.allowedProxies.includes(permission))) return c.body(null, 403);
      const policy = await getPolicy(c);
      if (kind === "download") {
        if (!policy.allowsDownload(service)) return c.body(null, 403);
      } else if (!policy.evaluateProxy(permission).allowed || !policy.evaluateProxy(service).allowed) {
        return c.body(null, 403);
      }
      const provider = options.catalog.providers.find((p) => p.service === service);
      if (!provider) return c.body(null, 404);
      if (!grant.allowedConnections?.includes(connectionId)) return c.body(null, 403);
      const proxy = await options.providerLoader.loadProxyExecutor(service);
      const prepare = kind === "download" ? proxy?.prepareDownload : proxy?.prepareStream;
      if (!prepare) return c.body(null, 404);
      const { method, url, body, signal } = c.req.raw;
      if (
        kind === "download" &&
        (body || c.req.header("transfer-encoding") !== undefined || (c.req.header("content-length") ?? "0") !== "0")
      )
        return c.body(null, 400);
      const headers = new Headers();
      for (const name of kind === "download"
        ? ["range", "if-none-match", "if-modified-since"]
        : ["git-protocol", "content-type", "content-encoding", "content-length"]) {
        const value = c.req.header(name);
        if (value !== undefined) headers.set(name, value);
      }
      const prefix = `/v1/${kind}/${service}/${encodeURIComponent(connectionId)}`;
      const parsed = new URL(url);
      if (!parsed.pathname.startsWith(prefix + "/") || parsed.pathname === prefix + "/") return c.body(null, 400);
      const oauthClientExtra =
        kind === "download" && provider.auth.some((a) => a.type === "oauth2" && a.clientConfigFields?.length)
          ? (await options.oauthClientConfigs.getSummary(service)).extra
          : undefined;
      const transfer = prepare({
        oauthClientExtra,
        method,
        body,
        signal,
        headers,
        path: parsed.pathname.slice(prefix.length) + parsed.search,
        gatewayPath: mount + prefix,
      });
      if (typeof transfer === "number") return c.body(null, transfer);
      if (transfer.access !== "read") {
        if (kind !== "git") return c.body(null, 403);
        const push = `${permission}-push`;
        if (transfer.access !== "write" || !grant.allowedProxies.includes(push) || !policy.evaluateProxy(push).allowed)
          return c.body(null, 403);
      }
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
          return trackTransfer(kind === "git" ? response : await downloadResponse(response, method));
        });
      } catch (error) {
        if (error instanceof ProviderDispatchRequestError) throw error;
        if (signal.aborted) return c.body(null, 400);
        if (
          error instanceof ProviderRequestError &&
          Number.isInteger(error.status) &&
          error.status >= 400 &&
          error.status < 500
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

async function downloadResponse(response: Response, method: string) {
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
  for (const name of ["content-length", "content-range", "etag", "last-modified", "accept-ranges"]) {
    const value = response.headers.get(name);
    if (value !== null) headers.set(name, value);
  }
  if (method === "HEAD") await body?.cancel().catch(() => undefined);
  return new Response(method === "HEAD" ? null : body, { status, headers });
}
