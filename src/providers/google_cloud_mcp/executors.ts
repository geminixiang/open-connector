import type { ProviderExecutors } from "../../core/types.ts";

import { requireOAuthCredential } from "../provider-credentials.ts";
import { defineProviderExecutors } from "../provider-executors.ts";
import { allowedServers } from "./policy.ts";
import { handlers } from "./runtime.ts";
export { credentialValidators, oauth } from "./oauth.ts";

const service = "google_cloud_mcp";
export const executors: ProviderExecutors = defineProviderExecutors({
  service,
  handlers,
  async createContext(context, fetcher) {
    const credential = await requireOAuthCredential(context, service);
    return {
      fetcher,
      signal: context.signal,
      accessToken: credential.accessToken,
      servers: allowedServers(context, credential),
    };
  },
});
