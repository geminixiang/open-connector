import type { ScopeFilter } from "./scope.ts";
import type { ActionMetadata, AuthType, ResolvedCredential } from "./types.ts";

export type PolicySource = "deployment" | "runtime" | "token";

export type PolicyErrorCode =
  | "action_not_allowed"
  | "action_blocked"
  | "proxy_not_allowed"
  | "proxy_blocked"
  | "connection_not_allowed"
  | "trigger_not_allowed"
  | "trigger_blocked"
  | "git_not_allowed"
  | "git_blocked";

export interface PolicyCheck {
  source: PolicySource;
  outcome: "allow_match" | "block_match" | "allow_miss";
  rule?: string;
}

export type ActionPolicyDecision =
  | { allowed: true; checks: PolicyCheck[] }
  | {
      allowed: false;
      code: PolicyErrorCode;
      message: string;
      checks: PolicyCheck[];
    };

export interface PolicyRules {
  allowedActions: string[];
  blockedActions: string[];
  allowedProxies: string[];
  blockedProxies: string[];
  allowedTriggers?: string[];
  blockedTriggers?: string[];
  allowedGit?: string[];
  blockedGit?: string[];
}

/** The connection facts a grant is checked against. */
export interface ConnectionGrantTarget {
  authType?: AuthType | "marketplace";
  profile?: { accountId?: string };
  id?: string;
  /** Isolation scope stored with the connection; absent for an unscoped connection. */
  scope?: string;
}

export interface GitGrant {
  connectionId: string;
  repository: string;
  access: "read" | "write";
}

export interface ExpectedAccount {
  connectionId: string;
  accountId: string;
}

export interface TokenPolicy {
  /** Immutable restrictions on explicit connection grants, never grants on their own. */
  expectedAccounts?: ExpectedAccount[];
  allowedActions: string[];
  blockedActions: string[];
  allowedProxies: string[];
  allowedConnections?: string[];
  allowedTriggers?: string[];
  allowedGit?: GitGrant[];
  /** Set from the stored runtime token, never from a request. Ignored when a token policy is updated. */
  scope?: string;
}

export interface RuntimePolicyState {
  deployment: PolicyRules;
  runtime: PolicyRules;
  updatedAt?: string;
}

export type ActionPolicyConfig = Partial<PolicyRules>;

interface CompiledRule {
  pattern: string;
  matches(value: string): boolean;
}

interface CompiledLayer {
  source: PolicySource;
  allowedActions: CompiledRule[];
  blockedActions: CompiledRule[];
  allowedProxies: CompiledRule[];
  blockedProxies: CompiledRule[];
  allowedTriggers: CompiledRule[];
  blockedTriggers: CompiledRule[];
  allowedGit: CompiledRule[];
  blockedGit: CompiledRule[];
}

/**
 * Immutable policy view shared by every policy consumer in one request.
 */
export class ActionPolicySnapshot {
  readonly state: RuntimePolicyState;
  private readonly layers: CompiledLayer[];
  private readonly runtimeLayers: CompiledLayer[];
  private readonly tokenProxyRules?: CompiledRule[];
  private readonly tokenTriggerRules?: CompiledRule[];
  private readonly gitGrants: readonly GitGrant[];
  private readonly allowedConnections: readonly string[];
  private readonly expectedAccounts: ReadonlyMap<string, string>;

  /** The only scope this request may read; every request without a scoped token sees only unscoped connections. */
  readonly within: ScopeFilter;

  constructor(deployment: PolicyRules, runtime: PolicyRules, token?: TokenPolicy, updatedAt?: string) {
    this.within = { scope: token?.scope };
    const deploymentRules = immutablePolicyRules(deployment);
    const runtimeRules = immutablePolicyRules(runtime);
    this.state = Object.freeze({ deployment: deploymentRules, runtime: runtimeRules, updatedAt });
    this.runtimeLayers = [compileLayer("deployment", deploymentRules), compileLayer("runtime", runtimeRules)];
    this.layers = this.runtimeLayers.slice();
    this.allowedConnections = token?.allowedConnections?.slice() ?? [];
    this.expectedAccounts = new Map(
      token?.expectedAccounts?.map(({ connectionId, accountId }) => [connectionId, accountId]),
    );
    this.gitGrants = token?.allowedGit ? structuredClone(token.allowedGit) : [];
    if (token) {
      const tokenRules = immutablePolicyRules({
        allowedActions: token.allowedActions,
        blockedActions: token.blockedActions,
        allowedProxies: token.allowedProxies,
        blockedProxies: [],
        allowedTriggers: token.allowedTriggers,
      });
      const tokenLayer = compileLayer("token", tokenRules);
      this.layers.push(tokenLayer);
      this.tokenProxyRules = tokenLayer.allowedProxies;
      this.tokenTriggerRules = tokenLayer.allowedTriggers;
    }
  }

  evaluate(action: ActionMetadata): ActionPolicyDecision {
    for (const layer of this.layers) {
      const blocked = layer.blockedActions.find((rule) => rule.matches(action.id));
      if (blocked) {
        return {
          allowed: false,
          code: "action_blocked",
          message: `${action.id} is blocked by the local action policy.`,
          checks: [{ source: layer.source, outcome: "block_match", rule: blocked.pattern }],
        };
      }
    }

    const checks: PolicyCheck[] = [];
    for (const layer of this.layers) {
      if (layer.allowedActions.length === 0) {
        continue;
      }
      const allowed = layer.allowedActions.find((rule) => rule.matches(action.id));
      if (!allowed) {
        return {
          allowed: false,
          code: "action_not_allowed",
          message: `${action.id} is not included in the local action allowlist.`,
          checks: [...checks, { source: layer.source, outcome: "allow_miss" }],
        };
      }
      checks.push({ source: layer.source, outcome: "allow_match", rule: allowed.pattern });
    }

    return { allowed: true, checks };
  }

  allowsScopedProxy(kind: "download" | "read", service: string): boolean {
    const permission = `${kind}:${service}`;
    if (!this.within.scope || !this.tokenProxyRules?.some((rule) => rule.pattern === permission)) return false;
    return this.evaluateHostProxy(service).allowed && this.evaluateHostProxy(permission).allowed;
  }

  private evaluateHostProxy(service: string): ActionPolicyDecision {
    for (const layer of this.runtimeLayers) {
      const blocked = layer.blockedProxies.find((rule) => rule.matches(service));
      if (blocked) {
        return {
          allowed: false,
          code: "proxy_blocked",
          message: `${service} proxy is blocked by the local proxy policy.`,
          checks: [{ source: layer.source, outcome: "block_match", rule: blocked.pattern }],
        };
      }
    }

    const checks: PolicyCheck[] = [];
    for (const layer of this.runtimeLayers) {
      if (layer.allowedProxies.length === 0) {
        continue;
      }
      const allowed = layer.allowedProxies.find((rule) => rule.matches(service));
      if (!allowed) {
        return {
          allowed: false,
          code: "proxy_not_allowed",
          message: `${service} proxy is not included in the local proxy allowlist.`,
          checks: [...checks, { source: layer.source, outcome: "allow_miss" }],
        };
      }
      checks.push({ source: layer.source, outcome: "allow_match", rule: allowed.pattern });
    }

    return { allowed: true, checks };
  }

  evaluateProxy(service: string): ActionPolicyDecision {
    const host = this.evaluateHostProxy(service);
    if (!host.allowed) return host;
    const { checks } = host;
    if (this.tokenProxyRules) {
      const allowed = this.tokenProxyRules.find((rule) => rule.matches(service));
      if (!allowed) {
        return {
          allowed: false,
          code: "proxy_not_allowed",
          message: `${service} proxy is not granted to this runtime token.`,
          checks: [...checks, { source: "token", outcome: "allow_miss" }],
        };
      }
      checks.push({ source: "token", outcome: "allow_match", rule: allowed.pattern });
    }

    return { allowed: true, checks };
  }

  // Deployment and runtime rules match operation IDs, e.g. github.* matches
  // github.read and github.write. Token grants are checked separately below.
  private evaluateProtocol(id: string, kind: "git" | "trigger"): ActionPolicyDecision {
    const label = kind === "git" ? "Git" : "Trigger";
    const allowedKey = kind === "git" ? "allowedGit" : "allowedTriggers";
    const blockedKey = kind === "git" ? "blockedGit" : "blockedTriggers";
    const checks: PolicyCheck[] = [];
    for (const layer of this.runtimeLayers) {
      const blocked = layer[blockedKey].find((rule) => rule.matches(id));
      if (blocked)
        return {
          allowed: false,
          code: `${kind}_blocked`,
          message: `${id} is blocked by the ${label} policy.`,
          checks: [{ source: layer.source, outcome: "block_match", rule: blocked.pattern }],
        };
    }
    for (const layer of this.runtimeLayers) {
      const allowed = layer[allowedKey];
      if (allowed.length === 0) continue;
      const match = allowed.find((rule) => rule.matches(id));
      if (!match)
        return {
          allowed: false,
          code: `${kind}_not_allowed`,
          message: `${id} is not included in the ${label} allowlist.`,
          checks: [...checks, { source: layer.source, outcome: "allow_miss" }],
        };
      checks.push({ source: layer.source, outcome: "allow_match", rule: match.pattern });
    }
    return { allowed: true, checks };
  }

  /** A write grant for acme/demo on "work" also permits reads there, but grants nothing on "personal". */
  evaluateGit(service: string, request: GitGrant): ActionPolicyDecision {
    const id = `${service}.${request.access}`;
    const decision = this.evaluateProtocol(id, "git");
    if (!decision.allowed) return decision;
    const grant = this.gitGrants.find(
      (grant) =>
        grant.connectionId === request.connectionId &&
        grant.repository === request.repository &&
        (grant.access === "write" || grant.access === request.access),
    );
    const { checks } = decision;
    if (!grant) {
      checks.push({ source: "token", outcome: "allow_miss" });
      return {
        allowed: false,
        code: "git_not_allowed",
        message: `${id} is not granted for this repository.`,
        checks,
      };
    }
    checks.push({ source: "token", outcome: "allow_match", rule: grant.repository });
    return { allowed: true, checks };
  }

  evaluateTrigger(id: string): ActionPolicyDecision {
    const decision = this.evaluateProtocol(id, "trigger");
    if (!decision.allowed) return decision;
    const { checks } = decision;
    if (this.tokenTriggerRules) {
      const match = this.tokenTriggerRules.find((rule) => rule.matches(id));
      if (!match)
        return {
          allowed: false,
          code: "trigger_not_allowed",
          message: `${id} is not granted to this runtime token.`,
          checks: [...checks, { source: "token", outcome: "allow_miss" }],
        };
      checks.push({ source: "token", outcome: "allow_match", rule: match.pattern });
    }
    return { allowed: true, checks };
  }

  pinsAccount(id: string): boolean {
    return this.expectedAccounts.has(id);
  }

  get hasAccountBindings(): boolean {
    return this.expectedAccounts.size > 0;
  }

  /** Public actions and proxies may skip grants only when no account is bound. */
  evaluateActionConnection(connection?: ConnectionGrantTarget): ActionPolicyDecision {
    return connection?.authType === "no_auth" && !this.hasAccountBindings
      ? { allowed: true, checks: [] }
      : this.evaluateConnection(connection);
  }

  /** A summary cannot attest to the credential about to refresh or run. */
  evaluateCredential(
    selectedId: string | undefined,
    connection: ConnectionGrantTarget | undefined,
    credential: ResolvedCredential | undefined,
  ): ActionPolicyDecision {
    if (!selectedId || connection?.id !== selectedId || connection.scope !== this.within.scope)
      return connectionDenied();
    const expected = this.expectedAccounts.get(selectedId);
    if (
      expected !== undefined &&
      (credential?.authType !== "oauth2" ||
        credential.metadata?.providerAccountVerified !== true ||
        credential.profile?.accountId !== expected)
    )
      return connectionDenied();
    return { allowed: true, checks: [] };
  }

  /** Scope isolation sits before the allowlist and cannot be widened by it. */
  evaluateConnection(connection?: ConnectionGrantTarget): ActionPolicyDecision {
    const connectionId = connection?.id;
    if (connection && connection.scope !== this.within.scope) return connectionDenied();
    if (this.hasAccountBindings) {
      if (!connectionId || !this.within.scope || connection?.authType === "no_auth" || !this.allowedConnections.length)
        return connectionDenied();
      const expected = this.expectedAccounts.get(connectionId);
      if (expected !== undefined && (connection?.authType !== "oauth2" || connection.profile?.accountId !== expected))
        return connectionDenied();
    }
    if (this.allowedConnections.length === 0) {
      return { allowed: true, checks: [] };
    }

    if (connectionId && this.allowedConnections.includes(connectionId)) {
      return {
        allowed: true,
        checks: [{ source: "token", outcome: "allow_match", rule: connectionId }],
      };
    }

    return connectionDenied(this.hasAccountBindings ? undefined : connectionId);
  }
}

function connectionDenied(connectionId?: string): Extract<ActionPolicyDecision, { allowed: false }> {
  return {
    allowed: false,
    code: "connection_not_allowed",
    message: connectionId
      ? `${connectionId} connection is not granted to this runtime token.`
      : "The selected connection is not granted to this runtime token.",
    checks: [{ source: "token", outcome: "allow_miss" }],
  };
}

/**
 * Deployment execution policy used to construct request-scoped policy snapshots.
 */
export class ActionPolicyService {
  readonly rules: PolicyRules;

  constructor(config: ActionPolicyConfig = {}) {
    this.rules = immutablePolicyRules(config);
  }

  createSnapshot(
    runtime: PolicyRules = emptyPolicyRules(),
    token?: TokenPolicy,
    updatedAt?: string,
  ): ActionPolicySnapshot {
    return new ActionPolicySnapshot(this.rules, runtime, token, updatedAt);
  }
}

export function emptyPolicyRules(): PolicyRules {
  return copyPolicyRules({});
}

export function copyPolicyRules(rules: ActionPolicyConfig): Required<PolicyRules> {
  return {
    allowedActions: rules.allowedActions?.slice() ?? [],
    blockedActions: rules.blockedActions?.slice() ?? [],
    allowedProxies: rules.allowedProxies?.slice() ?? [],
    blockedProxies: rules.blockedProxies?.slice() ?? [],
    allowedTriggers: rules.allowedTriggers?.slice() ?? [],
    blockedTriggers: rules.blockedTriggers?.slice() ?? [],
    allowedGit: rules.allowedGit?.slice() ?? [],
    blockedGit: rules.blockedGit?.slice() ?? [],
  };
}

function immutablePolicyRules(rules: ActionPolicyConfig): Required<PolicyRules> {
  const copy = copyPolicyRules(rules);
  for (const list of Object.values(copy)) Object.freeze(list);
  return Object.freeze(copy);
}

export function parseActionPolicyList(value: string | undefined): string[] {
  return (value ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
}

function compileLayer(source: PolicySource, rules: Required<PolicyRules>): CompiledLayer {
  return {
    source,
    allowedActions: rules.allowedActions.map(compileActionRule),
    blockedActions: rules.blockedActions.map(compileActionRule),
    allowedProxies: rules.allowedProxies.map(compileProxyRule),
    blockedProxies: rules.blockedProxies.map(compileProxyRule),
    allowedTriggers: rules.allowedTriggers.map(compileActionRule),
    blockedTriggers: rules.blockedTriggers.map(compileActionRule),
    allowedGit: rules.allowedGit.map(compileActionRule),
    blockedGit: rules.blockedGit.map(compileActionRule),
  };
}

function compileActionRule(pattern: string): CompiledRule {
  if (pattern === "*") {
    return { pattern, matches: () => true };
  }
  if (pattern.endsWith(".*")) {
    const prefix = pattern.slice(0, -1);
    return { pattern, matches: (actionId) => actionId.startsWith(prefix) };
  }
  return { pattern, matches: (actionId) => actionId === pattern };
}

function compileProxyRule(pattern: string): CompiledRule {
  return { pattern, matches: pattern === "*" ? () => true : (service) => service === pattern };
}
