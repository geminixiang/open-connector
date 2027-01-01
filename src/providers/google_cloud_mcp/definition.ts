import type { ProviderDefinition } from "../../core/types.ts";

import { googleCloudTokenUrl } from "../google_cloud/endpoints.ts";
import { cloudPlatformScope, googleCloudMcpActions } from "./actions.ts";

const scopes = ["openid", "email", cloudPlatformScope];

export const provider: ProviderDefinition = {
  service: "google_cloud_mcp",
  displayName: "Google Cloud MCP",
  description:
    "Discover and call operator-enabled Google Cloud MCP tools as a verified Google user. Requires a dedicated OAuth client with cloud-platform access, including writes permitted by IAM. Separate from Artifact Registry access.",
  categories: ["Developer Tools", "Infrastructure"],
  homepageUrl: "https://docs.cloud.google.com/mcp/supported-products",
  authTypes: ["oauth2"],
  auth: [
    {
      type: "oauth2",
      authorizationUrl: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenUrl: googleCloudTokenUrl,
      revocationUrl: "https://oauth2.googleapis.com/revoke",
      tokenEndpointAuthMethod: "client_secret_post",
      authorizationParams: { access_type: "offline", prompt: "consent" },
      clientConfigFields: [
        {
          key: "mcpTools",
          label: "Allowed Google Cloud MCP servers and tools",
          inputType: "textarea",
          required: false,
          secret: false,
          description:
            "One exact server [tool] per line. Use the catalog hostname, adding the path only for paths other than /mcp. Server alone enables discovery. No wildcards. Empty disables all servers.",
        },
        {
          key: "quotaProject",
          label: "Google Cloud quota project ID",
          inputType: "text",
          required: false,
          secret: false,
          description: "Optional project ID for quota and billing, sent as x-goog-user-project on MCP requests.",
        },
      ],
      requiredScopes: scopes,
      scopes,
    },
  ],
  actions: googleCloudMcpActions,
};
