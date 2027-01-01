# Google Cloud MCP endpoint catalog

Source: [Google Cloud MCP servers](https://docs.cloud.google.com/mcp/supported-products#google-cloud-mcp-servers), English snapshot marked 2026-12-17 UTC. Only this table is included, not the separate Google or Google Workspace tables.

The table has 69 product rows. Of 684 entries, four are REGION templates (AlloyDB, Apigee API hub, Google Security Operations, Apache Airflow); the last two have no concrete entries in this table. No regional hostname is inferred. Cloud Asset Inventory and Policy Analyzer share one URL; both names are searchable on one entry. Reference links use the product's first reference or the Valkey-specific link for `memorystore.googleapis.com`.

The 679 unique concrete HTTPS endpoints use 268 hostnames and 20 paths. The exact `server` identifier omits only `/mcp` (213 entries). The remaining 466 include their path, for example `storage.googleapis.com/storage/mcp` and `aiplatform.googleapis.com/mcp/generate`. A hostname alone is not unique on 53 hosts. Catalog membership is not operator authorization.

## Operator-selected regions

Only the administrator's configuration reader should call `resolveCloudMcpServer(key)`. It returns a concrete record for an exact `server` ID or recognizes an exact hostname of the form `SERVICE.REGION.rep.googleapis.com` for these four documented templates:

- `alloydb`: AlloyDB for PostgreSQL
- `apihub`: Apigee API hub
- `chronicle`: Google Security Operations
- `composer`: Managed Service for Apache Airflow

For example, the key `composer.us-central1.rep.googleapis.com` resolves to `https://composer.us-central1.rep.googleapis.com/mcp`. A region is one lowercase label up to 63 characters, starting with a letter and containing letters, digits and single interior hyphens. Check the product documentation for a supported location: syntactic validation does not establish regional availability. There is no wildcard, automatic region expansion, URL input or fallback to a global endpoint. Resolution leaves the 679-entry static list unchanged.

Store the resolved entry alongside explicit tool grants. Discovery and dispatch must match only those configured entries and use the stored endpoint as-is. Never pass a caller's key to the resolver at dispatch.

## Offline refresh

From the provider directory with OC development dependencies installed and a reviewed local copy of the official HTML:

```sh
node generate-servers.ts /path/to/supported-products.html > candidate.ts
diff -u servers.ts candidate.ts
```

Review every change against the official source, especially new hosts, regional templates, path groupings, and aliases. Replace `servers.ts` only after review. Keep tool grants explicit and separate. The generator never downloads anything, calls servers, edits output files, or changes permissions. `generate-servers.test.ts` covers synthetic input and the static registry.
