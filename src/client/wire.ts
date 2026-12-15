import type { JSONSchema } from "./schema.js";

/** https://modelcontextprotocol.io/specification/2025-11-25/server/tools */
export type ToolAnnotations = {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
};

export type ContentBlock =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: "audio"; data: string; mimeType: string }
  | {
      type: "resource_link";
      uri: string;
      name: string;
      description?: string;
      mimeType?: string;
    };

export type CallToolResult = {
  content: ContentBlock[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
};

export type ToolMeta = {
  ui?: {
    resourceUri?: string;
    /**
     * `["app"]` hides the tool from the model and leaves it callable from the
     * UI. Hosts enforce this, so it isn't access control.
     */
    visibility?: ("model" | "app")[];
  };
} & Record<string, unknown>;

/** https://github.com/modelcontextprotocol/ext-apps/blob/main/specification/2026-01-26/apps.mdx */
export type UiResourceSettings = {
  /** Hosts block every origin not listed. */
  csp?: {
    connectDomains?: string[];
    /** Images, scripts, styles, fonts and media. */
    resourceDomains?: string[];
    frameDomains?: string[];
    baseUriDomains?: string[];
  };
  permissions?: {
    camera?: Record<string, never>;
    microphone?: Record<string, never>;
    geolocation?: Record<string, never>;
    clipboardWrite?: Record<string, never>;
  };
  /** Each host has its own format for this. */
  domain?: string;
  prefersBorder?: boolean;
};

export type ListedTool = {
  name: string;
  title?: string;
  description: string;
  inputSchema: JSONSchema;
  outputSchema?: JSONSchema;
  annotations?: ToolAnnotations;
  _meta?: ToolMeta;
};

export type ListedResource = {
  uri: string;
  name: string;
  title?: string;
  description: string;
  mimeType: string;
  _meta?: Record<string, unknown>;
};

export type ResourceContent = {
  uri: string;
  mimeType: string;
  text: string;
  _meta?: Record<string, unknown>;
};

/** Fields that only MCP 2026-07-28 results carry. */
type ModernResult = { resultType?: "complete"; _meta?: Record<string, unknown> };
type Cacheable = ModernResult & { ttlMs?: number; cacheScope?: "public" | "private" };

export type MethodResults = {
  "tools/list": { tools: ListedTool[] } & Cacheable;
  "tools/call": CallToolResult & ModernResult;
  "resources/list": { resources: ListedResource[] } & Cacheable;
  "resources/read": { contents: ResourceContent[] } & Cacheable;
};

export type JsonRpcSuccess<T> = { jsonrpc: "2.0"; id: string | number; result: T };

export type JsonRpcFailure = {
  jsonrpc: "2.0";
  id: string | number | null;
  error: { code: number; message: string };
};

export type JsonRpcResponse<T = unknown> = JsonRpcSuccess<T> | JsonRpcFailure;
