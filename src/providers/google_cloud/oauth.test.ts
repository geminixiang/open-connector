import type { ResolvedCredential } from "../../core/types.ts";

import { afterEach, expect, it, vi } from "vitest";
import { createCatalogStore } from "../../catalog-store.ts";
import { OAuthClientConfigService } from "../../oauth/oauth-client-config-service.ts";
import { OAuthCredentialRefreshService } from "../../oauth/oauth-credential-refresh-service.ts";
import { ProviderLoader } from "../provider-loader.ts";
import { provider } from "./definition.ts";
import { credentialValidators, oauth } from "./oauth.ts";
import { prepareRead } from "./read.ts";

const account = { subject: "google-subject", email: "owner@example.invalid" };
const claims = { sub: account.subject, email: account.email, email_verified: true };
const userInfoUrl = "https://openidconnect.googleapis.com/v1/userinfo";
const client = {
  service: provider.service,
  clientId: "cloud-client",
  clientSecret: "fixture",
  extra: {},
  secretExtra: {},
};
const forged = {
  verifiedAccount: { subject: "forged", email: "fake@example.invalid" },
  currentAccount: claims,
  email_verified: true,
};

function credential(): Extract<ResolvedCredential, { authType: "oauth2" }> {
  return {
    authType: "oauth2",
    accessToken: "initial",
    refreshToken: "offline",
    tokenType: "Bearer",
    profile: { accountId: account.subject, displayName: "Cloud account", grantedScopes: [] },
    metadata: { oauthClientId: client.clientId, ...forged },
    verifiedAccount: account,
  };
}

function refreshService() {
  const configs = new OAuthClientConfigService({
    catalog: createCatalogStore([provider]),
    origin: "https://host.example",
    store: { get: async () => client, list: async () => [client], set: vi.fn(), delete: vi.fn() },
  });
  return new OAuthCredentialRefreshService(
    configs,
    new ProviderLoader({ [provider.service]: async () => ({ executors: {}, oauth }) }),
  );
}

function stubRefresh(userInfo: Response, scope?: string) {
  const fetcher = vi.fn<typeof fetch>(async (url, init) => {
    if (String(url) === "https://oauth2.googleapis.com/token") {
      expect(init?.method).toBe("POST");
      const form = new URLSearchParams(String(init?.body));
      expect(form.get("grant_type")).toBe("refresh_token");
      expect(form.get("client_id")).toBe(client.clientId);
      expect(form.get("refresh_token")).toBe("offline");
      return Response.json({ access_token: "renewed", refresh_token: "rotated", scope, ...forged });
    }
    expect(String(url)).toBe(userInfoUrl);
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer renewed");
    return userInfo;
  });
  vi.stubGlobal("fetch", fetcher);
  return fetcher;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

it("requests read-only Cloud access without Workspace sharing or service accounts", () => {
  expect(provider.authTypes).toEqual(["oauth2"]);
  expect(provider.actions).toEqual([]);
  expect(provider.auth).toMatchObject([
    {
      type: "oauth2",
      scopes: ["openid", "email", "https://www.googleapis.com/auth/cloud-platform.read-only"],
      requiredScopes: ["openid", "email"],
      clientConfigFields: [
        { key: "garRepositories", inputType: "textarea", required: false, secret: false },
        { key: "garReadRepositories", inputType: "textarea", required: false, secret: false },
      ],
      authorizationParams: { access_type: "offline", prompt: "consent" },
    },
  ]);
  expect(provider.auth[0]).not.toHaveProperty("sharedAuthorization");
  expect(provider.auth[0]).not.toHaveProperty("clientFamily");
});

it("uses UserInfo for the principal and keeps email out of the public profile", async () => {
  const fetcher = vi.fn<typeof fetch>(async () => Response.json({ ...claims, name: account.email }));
  const result = await credentialValidators.oauth2(credential(), { fetcher });
  expect(fetcher).toHaveBeenCalledOnce();
  expect(fetcher.mock.calls[0]?.[0]).toBe(userInfoUrl);
  expect(new Headers(fetcher.mock.calls[0]?.[1]?.headers).get("authorization")).toBe("Bearer initial");
  expect(result).toEqual({
    profile: { accountId: account.subject, displayName: "Google Cloud account" },
    metadata: { currentAccount: { sub: account.subject } },
    verifiedAccount: account,
  });
});

it.each([
  { reason: "missing subject", change: { sub: undefined } },
  { reason: "padded subject", change: { sub: " padded" } },
  { reason: "email as subject", change: { sub: account.email } },
  { reason: "invalid email", change: { email: "invalid" } },
  { reason: "service account", change: { email: "bot@project.iam.gserviceaccount.com" } },
  { reason: "missing verification", change: { email_verified: undefined } },
  { reason: "unverified email", change: { email_verified: false } },
  { reason: "string verification", change: { email_verified: "true" } },
])("rejects $reason despite stored identity metadata", async ({ change }) => {
  const fetcher = async () => Response.json({ ...claims, ...change });
  await expect(credentialValidators.oauth2(credential(), { fetcher })).rejects.toMatchObject({ status: 502 });
});

it("requires offline access", async () => {
  const fetcher = vi.fn<typeof fetch>();
  await expect(
    credentialValidators.oauth2({ ...credential(), refreshToken: undefined }, { fetcher }),
  ).rejects.toMatchObject({ status: 502 });
  expect(fetcher).not.toHaveBeenCalled();
});

it.each([undefined, "openid", "openid email extra"])("renews with reported scope %s", async (scope) => {
  const fetcher = stubRefresh(Response.json(claims), scope);
  const next = await refreshService().refresh(provider.service, credential());
  expect(next.verifiedAccount).toEqual(account);
  expect(next.refreshToken).toBe("rotated");
  expect(next.profile.grantedScopes).toEqual(scope?.split(" ") ?? []);
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it.each([
  { reason: "different subject", change: { sub: "other" } },
  { reason: "changed email", change: { email: "new@example.invalid" } },
  { reason: "lost verification", change: { email_verified: false } },
])("requires reauthorization on $reason before releasing a refreshed credential", async ({ change }) => {
  stubRefresh(Response.json({ ...claims, ...change }));
  await expect(refreshService().refresh(provider.service, credential())).rejects.toMatchObject({
    code: "oauth_reauth_required",
  });
});

it("does not spend a refresh token with another client", async () => {
  const fetcher = stubRefresh(Response.json(claims));
  const stored = credential();
  stored.metadata.oauthClientId = "workspace";
  await expect(refreshService().refresh(provider.service, stored)).rejects.toMatchObject({
    code: "oauth_token_refresh_failed",
  });
  expect(fetcher).not.toHaveBeenCalled();
});

it("keeps UserInfo outages transient on login and refresh", async () => {
  const unavailable = () => Response.json({}, { status: 503 });
  await expect(credentialValidators.oauth2(credential(), { fetcher: async () => unavailable() })).rejects.toMatchObject(
    { status: 503 },
  );
  const fetcher = stubRefresh(unavailable());
  await expect(refreshService().refresh(provider.service, credential())).rejects.toMatchObject({ status: 503 });
  expect(fetcher).toHaveBeenCalledTimes(2);
});

it("never substitutes stored identity metadata for proof or client binding on a repository read", async () => {
  const upstream = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", upstream);
  const request = new Request("https://connector.invalid");
  const transfer = prepareRead({
    method: request.method,
    headers: request.headers,
    body: request.body,
    signal: request.signal,
    path: "/projects/example-project/locations/us-central1/repositories/private",
    expectedAccount: account.subject,
    oauthClientId: client.clientId,
    oauthClientExtra: { garReadRepositories: "https://us-central1-npm.pkg.dev/example-project/private" },
  });
  if (typeof transfer === "number") throw Error("Unexpected preparation failure");
  for (const value of [
    { ...credential(), verifiedAccount: undefined },
    { ...credential(), verifiedAccount: forged.verifiedAccount },
    {
      ...credential(),
      profile: { ...credential().profile, accountId: "reconnected" },
      verifiedAccount: { ...account, subject: "reconnected" },
    },
    { ...credential(), metadata: {} },
    { ...credential(), accessToken: "" },
  ])
    await expect(transfer.send({ getCredential: async () => value })).rejects.toMatchObject({ status: 403 });
  expect(upstream).not.toHaveBeenCalled();
});
