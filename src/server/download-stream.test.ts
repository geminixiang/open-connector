import type { ProxyStreamRequest } from "../core/types.ts";
import type { CustomProvider } from "../provider.ts";

import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate } from "node:timers/promises";
import { describe, expect, it, onTestFinished } from "vitest";
import { createConnectorRuntime } from "./connector-runtime.ts";

const service = "flowfiles";
const publicOrigin = "https://host.example";

async function download(
  source: (signal: AbortSignal) => ReadableStream<Uint8Array>,
  mime = "application/octet-stream",
) {
  const root = await mkdtemp(join(tmpdir(), "stream-flow-"));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const catalogDir = join(root, "catalog");
  await mkdir(catalogDir);
  const provider: CustomProvider = {
    definition: {
      service,
      displayName: "Flow Files",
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
          prepareDownload: ({ signal }: ProxyStreamRequest) => ({
            access: "read" as const,
            async send() {
              return new Response(source(signal), { headers: { "content-type": mime } });
            },
          }),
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
  async function post(path: string, body: unknown) {
    const response = await runtime.fetch(
      new Request(publicOrigin + path, {
        method: "POST",
        headers: { "authorization": "Bearer admin-token", "content-type": "application/json" },
        body: JSON.stringify(body),
      }),
    );
    expect(response.status).toBe(200);
    return response.json();
  }
  const scope = "alice";
  const {
    data: { id },
  } = await post(`/v1/connections/${service}/connect/api-key`, { scope, apiKey: "fixture" });
  const { token } = await post("/api/runtime-tokens", {
    name: "flow",
    scope,
    allowedActions: [],
    blockedActions: ["*"],
    allowedConnections: [id],
    allowedProxies: [`download:${service}`],
  });
  const caller = new AbortController();
  const response = await runtime.fetch(
    new Request(`${publicOrigin}/v1/download/${service}/${id}/folder/file.bin`, {
      headers: { authorization: `Bearer ${token}` },
      signal: caller.signal,
    }),
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toBe("application/octet-stream");
  if (!response.body) throw new Error("Missing download body");
  return { runtime, caller, reader: response.body.getReader() };
}

describe("download streaming", () => {
  it.each(["application/octet-stream", "application/x-flow", "text/html; charset=utf-8"])(
    "delivers the first byte before the tail is available for %s",
    async (mime) => {
      const tail = Promise.withResolvers<void>();
      const { reader } = await download(
        () =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Uint8Array.of(255));
            },
            async pull(controller) {
              await tail.promise;
              controller.enqueue(Uint8Array.of(0, 128));
              controller.close();
            },
          }),
        mime,
      );
      expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(255) });
      tail.resolve();
      expect(await reader.read()).toEqual({ done: false, value: Uint8Array.of(0, 128) });
      expect((await reader.read()).done).toBe(true);
    },
  );

  it("bounds read-ahead for a paused reader and delivers all 26 MiB in order", async () => {
    const size = 256 * 1024;
    const count = 104;
    let produced = 0;
    const { reader } = await download(
      () =>
        new ReadableStream<Uint8Array>({
          pull(controller) {
            controller.enqueue(new Uint8Array(size).fill(produced++));
            if (produced === count) controller.close();
          },
        }),
    );
    let received = 0;
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (received === 0) {
        await setImmediate();
        expect(produced).toBeLessThanOrEqual(4);
      }
      const bytes = Buffer.from(chunk.value);
      for (let offset = 0; offset < bytes.length;) {
        const length = Math.min(size - (received % size), bytes.length - offset);
        const expected = Buffer.alloc(length, Math.floor(received / size));
        expect(bytes.subarray(offset, offset + length).equals(expected)).toBe(true);
        offset += length;
        received += length;
      }
    }
    expect(received).toBe(26 * 1024 * 1024);
  });

  it.each(["reader cancellation", "caller abort", "runtime shutdown"])(
    "aborts the provider signal on %s after streaming begins",
    async (reason) => {
      let stopped = false;
      const { reader, caller, runtime } = await download(
        (signal) =>
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(Uint8Array.of(42));
              signal.addEventListener(
                "abort",
                () => {
                  stopped = true;
                  controller.error(signal.reason);
                },
                { once: true },
              );
            },
          }),
      );
      expect((await reader.read()).value).toEqual(Uint8Array.of(42));
      expect(stopped).toBe(false);
      const pending = reader.read().then(
        ({ done }) => done,
        () => true,
      );
      if (reason === "reader cancellation") await reader.cancel();
      else if (reason === "caller abort") caller.abort();
      else await runtime.close();
      expect(stopped).toBe(true);
      expect(await pending).toBe(true);
    },
  );
});
