import type { ExecutionContext, ProviderDownloadRequest, ProviderProxyExecutor } from "../../core/types.ts";

import { verifiedCloudAccount } from "../../oauth/verified-account.ts";
import { createProviderFetch, providerResponseError } from "../provider-runtime.ts";
import { allowsRepository, approvedRedirect, parseArtifactPath } from "./registry.ts";

type Artifact = NonNullable<ReturnType<typeof parseArtifactPath>>;
const mime: Record<Artifact["kind"], string[]> = {
  tgz: ["application/octet-stream", "application/gzip", "application/x-gzip"],
  wheel: ["application/octet-stream", "application/zip"],
  metadata: ["application/json", "application/vnd.npm.install-v1+json"],
  simple: ["text/html", "application/vnd.pypi.simple.v1+html", "application/vnd.pypi.simple.v1+json"],
};
const transport = createProviderFetch();

export const prepareDownload: NonNullable<ProviderProxyExecutor["prepareDownload"]> = (request) => {
  const { method, headers, body } = request;
  if ((method !== "GET" && method !== "HEAD") || body || headers.has("range")) return 400;
  const artifact = parseArtifactPath(request.path);
  if (!artifact) return 400;
  if (!allowsRepository(request, artifact.repository)) return 403;
  return { send: (context) => download(artifact, request, context) };
};

async function requestArtifact(artifact: Artifact, init: RequestInit): Promise<Response> {
  const response = await transport(artifact.origin + artifact.path, init);
  if (response.status !== 307 || (artifact.kind !== "tgz" && artifact.kind !== "wheel")) return response;
  const next = approvedRedirect(artifact.repository, response.headers.get("location") ?? "");
  void response.body?.cancel().catch(() => undefined);
  if (!next || URL.parse(next)?.origin !== artifact.origin) return new Response(null, { status: 502 });
  init.signal?.throwIfAborted();
  return transport(next, init);
}

async function download(
  artifact: Artifact,
  { method, signal: caller, expectedAccount }: ProviderDownloadRequest,
  context: ExecutionContext,
): Promise<Response> {
  const idle = new AbortController();
  const signal = AbortSignal.any([caller, context.signal ?? caller, idle.signal]);
  signal.throwIfAborted();
  const credential = await context.getCredential("google_cloud");
  signal.throwIfAborted();
  if (
    credential?.authType !== "oauth2" ||
    !credential.accessToken?.trim() ||
    (expectedAccount !== undefined && credential.profile.accountId !== expectedAccount) ||
    !verifiedCloudAccount(credential.profile.accountId, credential.verifiedAccount)
  )
    return new Response(null, { status: 403 });

  const { kind } = artifact;
  const limit = (kind === "tgz" || kind === "wheel" ? 64 : 8) * 1024 * 1024;
  let timer: ReturnType<typeof setTimeout>;
  const clear = () => clearTimeout(timer);
  const active = () => {
    clear();
    timer = setTimeout(() => idle.abort(new DOMException("Artifact download stalled", "TimeoutError")), 120_000);
  };
  let streaming = false;
  active();
  try {
    const response = await requestArtifact(artifact, {
      method,
      signal,
      redirect: "manual",
      headers: { "authorization": `Bearer ${credential.accessToken}`, "accept-encoding": "identity" },
    });
    const { headers, status, body } = response;
    const type = headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
    const length = headers.get("content-length");
    const expected = length === null ? undefined : Number(length);
    if (
      signal.aborted ||
      status !== 200 ||
      !type ||
      !mime[kind].includes(type) ||
      headers.has("content-encoding") ||
      headers.has("content-range") ||
      (length !== null && (!/^\d+$/.test(length) || Number(length) > limit)) ||
      (method === "GET" && !body)
    ) {
      void body?.cancel().catch(() => undefined);
      signal.throwIfAborted();
      return new Response(null, { status: status >= 400 ? status : 502 });
    }
    const kept = new Headers({ "content-type": type });
    if (length !== null) kept.set("content-length", length);
    if (method === "HEAD" || !body) {
      void body?.cancel().catch(() => undefined);
      return new Response(null, { headers: kept });
    }
    let bytes = 0;
    let controller: TransformStreamDefaultController<Uint8Array>;
    const abort = () => controller.error(signal.reason);
    const stream = new TransformStream<Uint8Array, Uint8Array>({
      start(sink) {
        controller = sink;
      },
      transform(chunk, controller) {
        if (!chunk.byteLength) return;
        bytes += chunk.byteLength;
        if (bytes > (expected ?? limit)) throw providerResponseError("Artifact exceeds download limit");
        active();
        controller.enqueue(chunk);
      },
      flush() {
        if (expected !== undefined && bytes !== expected) throw providerResponseError("Incomplete artifact download");
      },
    });
    active();
    signal.addEventListener("abort", abort, { once: true });
    const finish = () => {
      clear();
      signal.removeEventListener("abort", abort);
    };
    void body.pipeTo(stream.writable, { signal }).then(finish, finish);
    streaming = true;
    return new Response(stream.readable, { headers: kept });
  } finally {
    if (!streaming) clear();
  }
}
