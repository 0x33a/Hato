import type { AgentTool } from "@earendil-works/pi-agent-core";

/**
 * Type-erased heterogeneous AgentTool list element matching `@earendil-works/pi-agent-core`'s
 * `Agent["tools"]` contract (`AgentTool<any>[]`), required because `AgentTool.execute` is
 * contravariant in `TParameters`.
 */
// biome-ignore lint/suspicious/noExplicitAny: upstream pi-agent-core requires AgentTool<any> for heterogeneous tool lists
export type AnyAgentTool = AgentTool<any>;
