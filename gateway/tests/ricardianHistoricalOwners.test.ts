/** SPDX-License-Identifier: Apache-2.0 */
import { parseRicardianHistoricalOwners } from '../src/config/ricardianHistoricalOwners';

const active = JSON.stringify([
  { id: 'platform-main', secret: 'x' },
  { id: 'platform-two', secret: 'x' },
]);
const parse = (value: unknown) => parseRicardianHistoricalOwners(JSON.stringify(value), active);

describe('retired platform service ids', () => {
  it('grants nothing by default', () => {
    expect(parseRicardianHistoricalOwners(undefined, active).size).toBe(0);
    expect(parseRicardianHistoricalOwners(' ', active).size).toBe(0);
  });

  it('maps an active service to its retired ids', () => {
    expect(parse({ 'platform-main': ['platform-old'] }).get('platform-main')).toEqual([
      'platform-old',
    ]);
  });

  it.each([
    ['an id that is still in use', { 'platform-main': ['platform-two'] }],
    ['its own id', { 'platform-main': ['platform-main'] }],
    ['an unknown current service', { 'platform-new': ['platform-old'] }],
    ['one id under two services', { 'platform-main': ['old'], 'platform-two': ['old'] }],
    ['an empty list', { 'platform-main': [] }],
    ['a wildcard', { 'platform-main': ['*'] }],
    ['a list', ['platform-old']],
  ])('refuses %s', (_case, value) => {
    expect(() => parse(value)).toThrow('GATEWAY_RICARDIAN_HISTORICAL_OWNERS_JSON');
  });
});
