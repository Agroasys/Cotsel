import assert from 'node:assert/strict';

export const COHORT_TRADE_STATES = Object.freeze([
  'LOCKED',
  'IN_TRANSIT',
  'ARRIVAL_CONFIRMED',
  'FROZEN',
  'CLOSED',
]);

/** ABI uint8 output alone does not establish historical enum semantics. Refuse an unsupported source layout. */
export function assertSupportedCohortContract(source) {
  const withoutComments = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, '');
  const enumeration = /\benum\s+TradeStatus\s*\{([^}]*)\}/.exec(withoutComments);
  assert.ok(enumeration, 'Candidate contract trade-state layout is unavailable');
  assert.deepEqual(
    enumeration[1]
      .split(',')
      .map((value) => value.trim())
      .filter(Boolean),
    COHORT_TRADE_STATES,
    'Candidate contract trade-state layout is unsupported; keep intake stopped and review a forward fix',
  );
}
