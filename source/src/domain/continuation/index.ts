/**
 * domain/continuation/index.ts — Public barrel exports for Smart Continuation domain.
 */

export * from './material-store';
export * from './agent';
export * from './outline-planner';
export * from './continuation-runner';
export * from './host-generation-bridge';
export * from './continuation-domain';
export type {
  ContinuationMaterialsDiagnostics,
  ContinuationStageRole,
  ContinuationStageTempo,
  ContinuationTurnFunction,
  ContinuationTurnMainlineDelta,
  ContinuationTurnPacing,
  ContinuationTurnTimeAdvance,
  StageOutlineNode,
  StageOutlineRawInvalid,
  StageOutlineTurn,
} from '../m5-contracts';
