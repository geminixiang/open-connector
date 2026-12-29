import type { TokenPolicy } from "../../core/action-policy.ts";
import type { IRuntimeTokenStore, RuntimeTokenRecord } from "./runtime-token-service.ts";

import { describe, expect, it, vi } from "vitest";
import { hashRuntimeToken, RuntimeTokenService } from "./runtime-token-service.ts";

describe("RuntimeTokenService", () => {
  it("rejects non-runtime-token values without reading the store", async () => {
    const store: IRuntimeTokenStore = {
      add: vi.fn(),
      list: vi.fn(async () => []),
      hasAny: vi.fn(async () => false),
      findByHash: vi.fn(),
      findById: vi.fn(),
      updatePolicy: vi.fn(),
      revoke: vi.fn(async () => false),
      markUsed: vi.fn(),
    };
    const service = new RuntimeTokenService(store);

    await expect(service.verifyToken("jwt.access.token")).resolves.toBe(false);
    expect(store.findByHash).not.toHaveBeenCalled();
    expect(store.markUsed).not.toHaveBeenCalled();
  });

  it("resolves stored tokens by hash into a scoped grant", async () => {
    const token = "oct_secret";
    const record = {
      id: "token-1",
      name: "Issue bot",
      tokenHash: hashRuntimeToken(token),
      allowedActions: ["github.*"],
      blockedActions: ["github.delete_repository"],
      allowedProxies: ["github"],
      allowedConnections: ["example:work"],
      createdAt: "2026-07-20T00:00:00.000Z",
    };
    const store: IRuntimeTokenStore = {
      add: vi.fn(),
      list: vi.fn(async () => [record]),
      hasAny: vi.fn(async () => true),
      findByHash: vi.fn(async () => record),
      findById: vi.fn(),
      updatePolicy: vi.fn(),
      revoke: vi.fn(async () => false),
      markUsed: vi.fn(),
    };

    await expect(new RuntimeTokenService(store).resolveToken(token)).resolves.toEqual({
      allowedGit: [],
      allowedTriggers: [],
      tokenId: "token-1",
      allowedActions: ["github.*"],
      blockedActions: ["github.delete_repository"],
      allowedProxies: ["github"],
      allowedConnections: ["example:work"],
    });
    expect(store.findByHash).toHaveBeenCalledWith(record.tokenHash);
    expect(store.list).not.toHaveBeenCalled();
    expect(store.markUsed).toHaveBeenCalledWith("token-1", expect.any(String));
  });

  it("keeps a matched token valid when the last-use write fails", async () => {
    const token = "oct_secret";
    const record = {
      id: "token-1",
      name: "Issue bot",
      tokenHash: hashRuntimeToken(token),
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedConnections: [],
      createdAt: "2026-07-20T00:00:00.000Z",
    };
    const store: IRuntimeTokenStore = {
      add: vi.fn(),
      list: vi.fn(async () => [record]),
      hasAny: vi.fn(async () => true),
      findByHash: vi.fn(async () => record),
      findById: vi.fn(),
      updatePolicy: vi.fn(),
      revoke: vi.fn(async () => false),
      markUsed: vi.fn(async () => {
        throw new Error("D1_ERROR: network connection lost");
      }),
    };
    const logger = { error: vi.fn(), info: vi.fn(), warn: vi.fn() };

    await expect(new RuntimeTokenService(store, logger).resolveToken(token)).resolves.toEqual({
      allowedGit: [],
      allowedTriggers: [],
      tokenId: "token-1",
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedConnections: [],
    });
    expect(logger.warn).toHaveBeenCalledWith(
      { tokenId: "token-1", err: expect.any(Error) },
      "runtime token last use update failed",
    );
  });

  it("preserves allowedConnections across create, list, resolve, and update", async () => {
    const service = new RuntimeTokenService(new MemoryRuntimeTokenStore());
    const created = await service.createToken("Issue bot", {
      allowedActions: ["github.*"],
      blockedActions: ["github.delete_repository"],
      allowedProxies: ["github"],
      allowedConnections: ["example:work", "example:personal"],
    });

    expect(created.record.allowedConnections).toEqual(["example:work", "example:personal"]);
    await expect(service.listTokens()).resolves.toMatchObject([
      { id: created.record.id, allowedConnections: ["example:work", "example:personal"] },
    ]);
    await expect(service.resolveToken(created.token)).resolves.toMatchObject({
      tokenId: created.record.id,
      allowedConnections: ["example:work", "example:personal"],
    });
    await expect(
      service.updateTokenPolicy(created.record.id, {
        allowedActions: ["github.get_current_user"],
        blockedActions: [],
        allowedProxies: ["slack"],
        allowedConnections: ["example:work"],
      }),
    ).resolves.toMatchObject({ allowedConnections: ["example:work"] });
    await expect(service.resolveToken(created.token)).resolves.toMatchObject({
      allowedConnections: ["example:work"],
    });
  });

  it("rejects duplicated direct account bindings before persistence", async () => {
    const store = new MemoryRuntimeTokenStore();
    const service = new RuntimeTokenService(store);
    const policy = { allowedActions: [], blockedActions: [], allowedProxies: [], allowedConnections: ["work"] };
    const expectedAccounts = [
      { connectionId: "work", accountId: "A" },
      { connectionId: "work", accountId: "B" },
    ];
    await expect(
      service.createToken("owner", policy, { scope: "tenant", expectedAccounts }).then(() => undefined),
    ).rejects.toMatchObject({ code: "invalid_input" });
    expect(await store.hasAny()).toBe(false);
  });

  it("enforces the HTTP account binding shape and exact UTF-8 limits at direct mint and policy replacement", async () => {
    const store = new MemoryRuntimeTokenStore();
    const service = new RuntimeTokenService(store);
    const policy = { allowedActions: [], blockedActions: [], allowedProxies: [], allowedConnections: ["work"] };
    const scope = "tenant";
    const account = { connectionId: "work", accountId: "A" };
    const badIds = [" ", " A", "A ", "a".repeat(257), "é".repeat(129)];
    const invalid = [
      ...badIds.map((accountId) => ({ ...account, accountId })),
      ...badIds.map((connectionId) => ({ ...account, connectionId })),
      { ...account, extra: true },
    ];
    for (const binding of invalid) {
      const grant = { ...policy, allowedConnections: [binding.connectionId] };
      const expectedAccounts = [binding];
      await expect(
        service.createToken("owner", grant, { scope, expectedAccounts }).then(() => undefined),
      ).rejects.toMatchObject({ code: "invalid_input" });
      // A malformed pre-existing record cannot be legitimized by a policy replacement.
      await store.add({
        ...grant,
        id: "existing",
        name: "owner",
        tokenHash: "inert",
        createdAt: new Date().toISOString(),
        scope,
        expectedAccounts,
      });
      await expect(service.updateTokenPolicy("existing", grant)).rejects.toMatchObject({ code: "invalid_input" });
      await store.revoke("existing");
    }
    expect(await store.hasAny()).toBe(false);
    const expectedAccounts = [{ ...account, accountId: "é".repeat(128) }];
    const { record } = await service.createToken("owner", policy, { scope, expectedAccounts });
    expect(await service.updateTokenPolicy(record.id, policy)).toMatchObject({ expectedAccounts });
  });

  it("defaults omitted allowedConnections to an unrestricted empty list", async () => {
    const created = await new RuntimeTokenService(new MemoryRuntimeTokenStore()).createToken("Issue bot");
    expect(created.record.allowedConnections).toEqual([]);
    expect(created.record).toMatchObject({
      allowedActions: [],
      blockedActions: [],
      allowedProxies: [],
      allowedConnections: [],
    });
  });
});

class MemoryRuntimeTokenStore implements IRuntimeTokenStore {
  private readonly tokens = new Map<string, RuntimeTokenRecord>();

  async hasAny(): Promise<boolean> {
    return this.tokens.size > 0;
  }

  async add(record: RuntimeTokenRecord): Promise<void> {
    this.tokens.set(record.id, record);
  }

  async list(): Promise<RuntimeTokenRecord[]> {
    return [...this.tokens.values()];
  }

  async findByHash(tokenHash: string): Promise<RuntimeTokenRecord | undefined> {
    return [...this.tokens.values()].find((token) => token.tokenHash === tokenHash);
  }

  async findById(id: string): Promise<RuntimeTokenRecord | undefined> {
    return this.tokens.get(id);
  }

  async updatePolicy(id: string, policy: TokenPolicy): Promise<RuntimeTokenRecord | undefined> {
    const token = this.tokens.get(id);
    if (!token) {
      return undefined;
    }
    const updated = {
      ...token,
      ...policy,
      allowedConnections: policy.allowedConnections ?? [],
    };
    this.tokens.set(id, updated);
    return updated;
  }

  async revoke(id: string): Promise<boolean> {
    return this.tokens.delete(id);
  }

  async markUsed(id: string, usedAt: string): Promise<void> {
    const token = this.tokens.get(id);
    if (token) {
      this.tokens.set(id, { ...token, lastUsedAt: usedAt });
    }
  }
}
