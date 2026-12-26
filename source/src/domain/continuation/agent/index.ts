/**
 * domain/continuation/agent/index.ts — Barrel for the Wave 8A continuation
 * agent modules (protocol, subagent runtime, main loop, history compactor,
 * handoff summarizer, SQL write transaction, web research client, worldbook
 * snapshot, run cache & prompt drift).
 *
 * Explicit re-exports below disambiguate names that more than one module
 * re-exports (the subagent runtime is the canonical definition site).
 */

export * from './agent-protocol';
export * from './agent-subagent-runtime';
export * from './agent-main-loop';
export * from './history-compactor';
export * from './handoff-summarizer';
export * from './sql-write-transaction';
export * from './web-research-client';
export * from './worldbook-snapshot';
export * from './run-cache-and-drift';

export {
  modelCallerFromGateway,
  runContinuationSubagent,
  type AgentModelCaller,
} from './agent-subagent-runtime';
export type { TokenCounter } from './handoff-summarizer';
export { DEFAULT_HISTORY_TOKEN_BUDGET } from './history-compactor';
