/**
 * T12 contract fixture for a settled world prediction (spec #37 T10/#47 consumes it; the world-model
 * experiment/prediction implementation itself belongs to T12).
 *
 * T10 must only react to this already-defined event by enqueuing a derived page_refresh job; it never
 * writes world_predictions, never runs an experiment and never claims end-to-end prediction settlement.
 */
export const PREDICTION_SETTLED_FIXTURE = Object.freeze({
  type: 'prediction_settled',
  predictionId: 'wpred_fixture_0001',
  taskId: 'task-fixture-1',
  sessionId: 'session-fixture-1',
  turn: 3,
  scope: Object.freeze({ type: 'task', id: 'task-fixture-1' }),
  outcome: 'observed_true',
  settledAt: '2026-12-22T10:00:00.000Z',
});

/** Structural assertion helper: T10 requires exactly these fields on the T12 contract. */
export function assertPredictionSettledContract(event) {
  const problems = [];
  if (event === null || typeof event !== 'object') return ['event must be an object'];
  if (event.type !== 'prediction_settled') problems.push('type must be prediction_settled');
  if (typeof event.predictionId !== 'string' || event.predictionId.length === 0) problems.push('predictionId is required');
  if (event.scope !== undefined) {
    if (typeof event.scope !== 'object' || event.scope === null) problems.push('scope must be an object when supplied');
    else if (typeof event.scope.type !== 'string' || typeof event.scope.id !== 'string') problems.push('scope requires type and id');
  }
  return problems;
}
