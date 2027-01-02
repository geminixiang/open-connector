import type { ExecutionContext, OAuthCredential } from "../../core/types.ts";
import type { AllowedServer } from "./config.ts";

import { verifiedCloudAccount } from "../../oauth/verified-account.ts";
import { ProviderRequestError } from "../provider-runtime.ts";
import { parseCloudMcpPolicy } from "./config.ts";

export function allowedServers(context: ExecutionContext, credential: OAuthCredential): readonly AllowedServer[] {
  const client = context.oauthClient;
  if (
    !client?.clientId ||
    credential.metadata.oauthClientId !== client.clientId ||
    credential.metadata.providerAccountVerified !== true ||
    !verifiedCloudAccount(credential.profile.accountId, credential.verifiedAccount)
  )
    throw new ProviderRequestError(403, "A verified Google Cloud MCP account and its original client are required.");
  return parseCloudMcpPolicy(client.extra, (message) => new ProviderRequestError(403, message));
}
