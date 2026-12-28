import type { ExecutionContext, ResolvedCredential } from "../../core/types.ts";

import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setDefaultGuardedFetchDnsLookup } from "../../core/guarded-fetch.ts";
import { prepareDownload } from "./download.ts";

const npm = "/us-central1-npm.pkg.dev/cloud-lab-1234/private";
const python = "/us-central1-python.pkg.dev/cloud-lab-1234/private";
const tgz = npm + "/@bound/mikan-lab-demo/-/mikan-lab-demo-1.0.0.tgz";
const wheel = python + "/files/mikan_lab_demo-1.0.0-py3-none-any.whl";
const metadata = npm + "/@bound%2fmikan-lab-demo";
const simple = python + "/simple/mikan-lab-demo/";
const redirect =
  "https://us-central1-npm.pkg.dev/artifacts-downloads/namespaces/cloud-lab-1234/repositories/private/downloads/opaque0123456789";
const binary = "application/octet-stream";
const credential: Extract<ResolvedCredential, { authType: "oauth2" }> = {
  authType: "oauth2",
  accessToken: randomUUID(),
  tokenType: "Bearer",
  metadata: {},
  profile: { accountId: "123456789", displayName: "Fixture", grantedScopes: [] },
  verifiedAccount: { subject: "123456789", email: "fixture@example.invalid" },
};
const context: ExecutionContext = {
  getCredential: async (service) => (service === "google_cloud" ? credential : undefined),
};
const upstream = vi.fn<typeof fetch>();
const lookup = vi.fn(async () => [{ address: "93.184.216.34", family: 4 }]);

const repositories = `https:/${npm}\nhttps:/${python}`;
function prepare(path: string, init?: RequestInit, garRepositories = repositories) {
  const { method, headers, body, signal } = new Request("https://connector.invalid", init);
  return prepareDownload({
    path,
    method,
    headers,
    body,
    signal,
    oauthClientExtra: { garRepositories },
  });
}
function send(path = tgz, init?: RequestInit, ctx = context) {
  const transfer = prepare(path, init);
  if (typeof transfer === "number") throw Error("Unexpected preparation failure");
  return transfer.send(ctx);
}
function reply(body: BodyInit | null, type = binary) {
  return new Response(body, { headers: { "content-type": type } });
}
beforeEach(() => {
  setDefaultGuardedFetchDnsLookup(lookup);
  vi.stubGlobal("fetch", upstream);
});
afterEach(() => {
  setDefaultGuardedFetchDnsLookup(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  upstream.mockReset();
  lookup.mockClear();
});

it("rejects unsupported requests before authorization", () => {
  expect(prepare(tgz, { method: "POST", body: "data" })).toBe(400);
  expect(prepare(tgz, { headers: { range: "bytes=1-2" } })).toBe(400);
  expect(prepare("/other.invalid/path")).toBe(400);
});

it("requires a configured repository before credential resolution", () => {
  expect(prepare(tgz, { headers: { garRepositories: `https:/${npm}` } }, "")).toBe(403);
  expect(prepare(tgz, undefined, `https:/${python}`)).toBe(403);
  expect(prepare(wheel.replace("/private/", "/other/"))).toBe(403);
});

it("requires verified OAuth before DNS", async () => {
  const denied: (ResolvedCredential | undefined)[] = [
    undefined,
    { authType: "no_auth" },
    { ...credential, verifiedAccount: undefined },
    { ...credential, verifiedAccount: { subject: "other", email: "other@example.invalid" } },
  ];
  for (const value of denied)
    expect((await send(tgz, undefined, { getCredential: async () => value })).status).toBe(403);

  expect(lookup).not.toHaveBeenCalled();
  expect(upstream).not.toHaveBeenCalled();
});

it("rejects private DNS answers", async () => {
  lookup.mockResolvedValueOnce([{ address: "127.0.0.1", family: 4 }]);
  await expect(send()).rejects.toThrow();
  expect(upstream).not.toHaveBeenCalled();
});

it.each([
  [tgz, binary],
  [wheel, binary],
  [metadata, "application/json"],
  [simple, "text/html; charset=UTF-8"],
])("keeps bytes for %s", async (path, type) => {
  const bytes = Uint8Array.of(255, 0, 128);
  upstream.mockResolvedValueOnce(reply(bytes, type));
  const result = await send(path, {
    headers: { "cookie": "ignored", "authorization": "ignored", "if-none-match": "ignored" },
  });
  expect(new Uint8Array(await result.arrayBuffer())).toEqual(bytes);
  const [url, init] = upstream.mock.calls[0];
  expect(String(url)).toBe("https:/" + path);
  expect(init?.redirect).toBe("manual");
  const headers = new Headers(init?.headers);
  expect([...headers.keys()].sort()).toEqual(["accept-encoding", "authorization"]);
  expect(headers.get("accept-encoding")).toBe("identity");
  expect(headers.get("authorization") === `Bearer ${credential.accessToken}`).toBe(true);
});

it("keeps HEAD bodyless", async () => {
  upstream.mockResolvedValueOnce(new Response(null, { headers: { "content-type": binary, "content-length": "12" } }));
  const result = await send(wheel, { method: "HEAD" });
  expect(upstream.mock.calls[0][1]?.method).toBe("HEAD");
  expect(result.body).toBeNull();
  expect(result.headers.get("content-length")).toBe("12");
});

it.each([tgz, wheel, metadata])("cancels HTML instead of serving %s", async (path) => {
  const cancel = vi.fn();
  upstream.mockResolvedValueOnce(reply(new ReadableStream({ cancel }), "text/html; charset=utf-8"));
  const result = await send(path);
  expect(result.status).toBe(502);
  expect(result.body).toBeNull();
  expect(cancel).toHaveBeenCalledOnce();
});

it.each([new URL(redirect).pathname, redirect])(
  "follows one approved npm 307 and checks DNS again %#",
  async (location) => {
    upstream
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }))
      .mockResolvedValueOnce(reply("ok"));
    expect(await (await send()).text()).toBe("ok");
    expect(String(upstream.mock.calls[1][0])).toBe(redirect);
    expect(lookup).toHaveBeenCalledTimes(2);
    const second = new Headers(upstream.mock.calls[1][1]?.headers);
    expect(second.get("authorization") === `Bearer ${credential.accessToken}`).toBe(true);
  },
);

const wheelRedirect = redirect.replace("-npm.", "-python.");
it.each([new URL(wheelRedirect).pathname, wheelRedirect])(
  "accepts one same-repository wheel 307 %#",
  async (location) => {
    upstream
      .mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }))
      .mockResolvedValueOnce(reply("wheel bytes"));
    const result = await send(wheel);
    expect(result.status).toBe(200);
    expect(await result.text()).toBe("wheel bytes");
    expect(String(upstream.mock.calls[1][0])).toBe(wheelRedirect);
    expect(lookup).toHaveBeenCalledTimes(2);
    expect(upstream.mock.calls[1][1]?.redirect).toBe("manual");
  },
);
it.each([
  wheelRedirect.replace("/private/", "/other/"),
  wheelRedirect + "?query",
  wheelRedirect.replace("cloud-lab-1234", "other-project"),
  wheelRedirect.replace("us-central1", "us-east1"),
])("refuses other wheel targets %#", async (location) => {
  upstream.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }));
  expect((await send(wheel)).status).toBe(502);
  expect(upstream).toHaveBeenCalledOnce();
});
it.each([
  [wheel, wheelRedirect, 2],
  [metadata, redirect, 1],
  [simple, wheelRedirect, 1],
] as const)("stops before following an extra hop for %s", async (path, location, count) => {
  upstream.mockImplementation(async () => new Response(null, { status: 307, headers: { location } }));
  expect((await send(path)).status).toBe(502);
  expect(upstream).toHaveBeenCalledTimes(count);
});
it("never follows a second npm redirect or a wheel redirect to npm", async () => {
  upstream.mockImplementation(async () => new Response(null, { status: 307, headers: { location: redirect } }));
  expect((await send()).status).toBe(502);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect((await send(wheel)).status).toBe(502);
  expect(upstream).toHaveBeenCalledTimes(3);
});

it.each(["https://other.invalid/", redirect.replace("/private/", "/other/"), redirect + "?extra=1"])(
  "refuses unapproved redirects %#",
  async (location) => {
    upstream.mockResolvedValueOnce(new Response(null, { status: 307, headers: { location } }));
    expect((await send()).status).toBe(502);
    expect(upstream).toHaveBeenCalledOnce();
  },
);

it.each([
  { "content-length": "9999999999" },
  { "content-length": "-1" },
  { "content-encoding": "gzip" },
  { "content-range": "bytes 0-1/3" },
])("rejects invalid headers %#", async (extra) => {
  const r = reply("x");
  for (const [name, value] of Object.entries(extra)) r.headers.set(name, value);
  upstream.mockResolvedValueOnce(r);
  expect((await send()).status).toBe(502);
});

it.each(["1", "3"])("rejects a mismatched length of %s", async (length) => {
  const r = reply("ab");
  r.headers.set("content-length", length);
  upstream.mockResolvedValueOnce(r);
  await expect((await send()).arrayBuffer()).rejects.toThrow();
});

it("bounds chunked metadata", async () => {
  const chunk = new Uint8Array(1024 * 1024);
  upstream.mockResolvedValueOnce(
    reply(
      new ReadableStream({
        pull(c) {
          c.enqueue(chunk);
        },
      }),
      "application/json",
    ),
  );
  await expect((await send(metadata)).arrayBuffer()).rejects.toThrow();
});

it.each(["caller", "context", "idle"])("stops a pending read on %s", async (source) => {
  vi.useFakeTimers();
  const cancel = vi.fn(),
    control = new AbortController();
  upstream.mockResolvedValueOnce(reply(new ReadableStream({ cancel })));
  const response = await send(
    tgz,
    { signal: source === "caller" ? control.signal : undefined },
    { ...context, signal: source === "context" ? control.signal : undefined },
  );
  const stopped = expect(response.arrayBuffer()).rejects.toThrow();
  if (source === "idle") await vi.advanceTimersByTimeAsync(120001);
  else control.abort();
  await stopped;
  expect(cancel).toHaveBeenCalledOnce();
});

it("drops buffered bytes on abort before the first pull", async () => {
  const control = new AbortController();
  const cancel = vi.fn();
  upstream.mockResolvedValueOnce(
    reply(
      new ReadableStream({
        start(c) {
          c.enqueue(Uint8Array.of(42));
        },
        cancel,
      }),
    ),
  );
  const response = await send(tgz, { signal: control.signal });
  control.abort();
  await expect(response.body!.getReader().read()).rejects.toThrow();
  expect(cancel).toHaveBeenCalledOnce();
});

it("cancels upstream when the consumer stops", async () => {
  const cancel = vi.fn();
  upstream.mockResolvedValueOnce(reply(new ReadableStream({ cancel })));
  const response = await send();
  await response.body?.cancel();
  expect(cancel).toHaveBeenCalledOnce();
});
