import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';

const require = createRequire(new URL('../../gateway/package.json', import.meta.url));
const yaml = require('js-yaml');

test('every runtime Compose source has unambiguous mapping keys', () => {
  for (const filename of [
    'docker-compose.services.yml',
    'docker-compose.migrations.yml',
    'docker-compose.indexer.yml',
    'docker-compose.gateway.yml',
    'docker-compose.relayer.yml',
  ]) {
    const source = readFileSync(new URL(`../../${filename}`, import.meta.url), 'utf8');
    assert.doesNotThrow(
      () => yaml.load(source),
      `Invalid or duplicated runtime configuration in ${filename}`,
    );
  }
});
