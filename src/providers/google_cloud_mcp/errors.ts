import type { CallToolResult, ProtocolError } from "@modelcontextprotocol/client";

import { ProtocolErrorCode } from "@modelcontextprotocol/client";
import { looseArray, optionalRecord } from "../../core/cast.ts";
import { parseProviderJsonBodyText, ProviderRequestError } from "../provider-runtime.ts";

const hints = {
  authentication: "Check the connected account and its OAuth access.",
  scope: "Check the connected account's cloud-platform OAuth scope.",
  access: "Check the cloud-platform OAuth scope, IAM, API enablement and organization policy.",
  iam: "Check the connected account's IAM permissions on the target resource.",
  api_disabled: "Check API enablement in the consumer project and whether the MCP server is enabled.",
  quota_project: "Check the quota project and serviceusage.services.use permission on it.",
  billing: "Check billing for the consumer project.",
  quota: "Check quota and rate limits for the API and consumer project.",
  invalid_arguments: "Check the request parameters and, for tool calls, the input schema in list_tools.",
  not_found: "Check the MCP endpoint, session, tool name and target resource.",
  input_required: "The tool requested additional input. Interactive continuation is not supported.",
  tool_error: "The tool reported an error. Check the arguments against list_tools and verify access to the target.",
  protocol: "Check the server's MCP support and request format.",
  interrupted: "Request interrupted. Check the service status.",
  invalid_output: "The result could not be returned safely. Check the result size and content.",
  request_failed: "Request failed. Check the configured server and service status.",
};
type Category = keyof typeof hints;

const reasons = new Map<unknown, Category>([
  ["ACCESS_TOKEN_SCOPE_INSUFFICIENT", "scope"],
  ["SERVICE_DISABLED", "api_disabled"],
  ["IAM_PERMISSION_DENIED", "iam"],
  ["USER_PROJECT_DENIED", "quota_project"],
  ["CONSUMER_INVALID", "quota_project"],
  ["BILLING_DISABLED", "billing"],
  ["RATE_LIMIT_EXCEEDED", "quota"],
  ["QUOTA_EXCEEDED", "quota"],
]);
const statuses = new Map<unknown, Category>([
  ["UNAUTHENTICATED", "authentication"],
  ["PERMISSION_DENIED", "access"],
  ["INVALID_ARGUMENT", "invalid_arguments"],
  ["NOT_FOUND", "not_found"],
  ["RESOURCE_EXHAUSTED", "quota"],
]);

const httpCategories = new Map<number, Category>([
  [401, "authentication"],
  [403, "access"],
  [404, "not_found"],
  [429, "quota"],
  [504, "interrupted"],
]);

// Only protocol fields select a fixed hint. Messages, metadata and free-form text are untrusted.
function googleCategory(value: unknown): Category | undefined {
  const body = optionalRecord(value);
  const error = optionalRecord(body?.error) ?? body;
  const details = error?.["@type"] ? [error] : looseArray(error?.details ?? value);
  for (const detail of details) {
    const info = optionalRecord(detail);
    if (info?.["@type"] !== "type.googleapis.com/google.rpc.ErrorInfo") continue;
    const category = reasons.get(info.reason);
    if (category) return category;
  }
  return statuses.get(error?.status);
}

/** Only this provider's fixed diagnostics can cross the shared MCP client's error mapping. */
export class CloudMcpError extends ProviderRequestError {
  readonly category: Category;

  constructor(category: Category, httpStatus?: number) {
    super(httpStatus ?? 502, httpStatus ? `HTTP ${httpStatus}. ${hints[category]}` : hints[category]);
    this.category = category;
  }

  static http(status: number, body: unknown): CloudMcpError {
    const category = googleCategory(body) ?? httpCategories.get(status) ?? "request_failed";
    return new CloudMcpError(category, status);
  }

  static protocol(error: ProtocolError): CloudMcpError {
    const fallback = error.code === ProtocolErrorCode.InvalidParams ? "invalid_arguments" : "protocol";
    return new CloudMcpError(googleCategory(error.data) ?? fallback);
  }

  static tool(result: CallToolResult): CloudMcpError {
    const category = googleCategory(result.structuredContent);
    if (category) return new CloudMcpError(category);
    for (const item of result.content) {
      if (item.type !== "text" || !item.text.trimStart().startsWith("{")) continue;
      const body = parseProviderJsonBodyText(item.text, {
        emptyBody: null,
        invalidJsonMessage: "Invalid tool error JSON",
        invalidJsonFallback: () => null,
      });
      const hint = googleCategory(body);
      if (hint) return new CloudMcpError(hint);
    }
    return new CloudMcpError("tool_error");
  }
}
