import type { CredentialValidators, VerifiedAccount } from "../../core/types.ts";
import type { ProviderOAuthRuntime } from "../../oauth/oauth-token.ts";
import type { ProviderRequestContext } from "../provider-runtime.ts";

import { optionalRawString, optionalRecord } from "../../core/cast.ts";
import { requestRefreshToken } from "../../oauth/oauth-token.ts";
import { verifiedCloudAccount } from "../../oauth/verified-account.ts";
import { revokeAccessToken } from "../gmail/shared/revocation.ts";
import { googleJsonRequest } from "../googledrive/runtime-request.ts";
import { providerResponseError } from "../provider-runtime.ts";
import { googleCloudTokenUrl } from "./endpoints.ts";

async function readCloudAccount(
  accessToken: string,
  { fetcher, signal }: ProviderRequestContext,
): Promise<VerifiedAccount | undefined> {
  const claims = optionalRecord(
    await googleJsonRequest<unknown>("https://openidconnect.googleapis.com/v1/userinfo", {
      accessToken,
      fetcher,
      signal,
      service: "Google UserInfo",
    }),
  );
  if (claims?.email_verified !== true) return;
  const subject = optionalRawString(claims.sub);
  const email = optionalRawString(claims.email);
  if (!subject || subject.includes("@") || !email || /[.@]gserviceaccount\.com$/i.test(email)) return;
  return verifiedCloudAccount(subject, { subject, email });
}

export const credentialValidators: Required<Pick<CredentialValidators, "oauth2">> = {
  async oauth2(input, context) {
    if (!input.refreshToken?.trim()) throw providerResponseError("Google Cloud requires offline access.");
    const verifiedAccount = await readCloudAccount(input.accessToken, context);
    if (!verifiedAccount) throw providerResponseError("Google Cloud requires a verified user account.");
    return {
      profile: { accountId: verifiedAccount.subject, displayName: "Google Cloud account" },
      metadata: { currentAccount: { sub: verifiedAccount.subject } },
      verifiedAccount,
    };
  },
};

export function cloudOAuth(
  service: "google_cloud" | "google_cloud_mcp",
): Required<Pick<ProviderOAuthRuntime, "refreshAccessToken" | "revokeAccessToken">> {
  return {
    revokeAccessToken,
    async refreshAccessToken({ clientConfig, refreshToken, fetcher, createError, metadata }) {
      if (clientConfig.service !== service || metadata.oauthClientId !== clientConfig.clientId) {
        throw createError("Reconnect Google Cloud with its original OAuth client.");
      }
      const refreshed = await requestRefreshToken({
        clientId: clientConfig.clientId,
        clientSecret: clientConfig.clientSecret,
        tokenUrl: googleCloudTokenUrl,
        tokenEndpointAuthMethod: "client_secret_post",
        refreshToken,
        createError,
      });
      refreshed.verifiedAccount = await readCloudAccount(refreshed.accessToken, { fetcher });
      return refreshed;
    },
  };
}
export const oauth: ReturnType<typeof cloudOAuth> = cloudOAuth("google_cloud");
