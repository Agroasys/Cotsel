import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { installedPackagePath } from '../installed-dependency-paths.mjs';

// These implementations compile the caller's ignore pattern before checking a
// filesystem path. The affected root-prefix construction first shipped in v14.
for (const [version, file, sha256] of [
  ['5.0.15', 'common.js', '715693b002f5b5c1d85a184573a79fbbbe911774635c4addfdfc90b271851c08'],
  ['7.1.7', 'common.js', 'b10c90b528b8275db37b47a394a589614017263f16cb7b50c01824ff4ef5536d'],
  ['7.2.3', 'common.js', 'b867e089ab5d4ab19a83e5b34da3dd7f4018fdf255fcacc681aab87d41dc77e8'],
  ['8.1.0', 'common.js', '4e80ee51c70adafa394aa6b6f4d98e0695d5ed1ca0cf4e21050b12c9fc7dad51'],
  [
    '10.5.0',
    'dist/commonjs/ignore.js',
    '793e155177f3b9600432ea3d0978c32ce0c9981c702fff77d587333fc731cfbb',
  ],
  [
    '10.5.0',
    'dist/esm/ignore.js',
    'e0c4fd1231423017907978530f4af1b04bbb3152f4206d869bd8ccc3c68264e2',
  ],
  [
    '13.0.6',
    'dist/commonjs/ignore.js',
    'aa243fa672eea1bb56218851e31fc69f0f9af4b715c310644540ad923b702a83',
  ],
  [
    '13.0.6',
    'dist/esm/ignore.js',
    '80b17fb0a70eab4ee40a0008657de1aaaf9dae2247a2d79489bd7e7befda708d',
  ],
]) {
  test(`glob ${version} has reviewed ignore source at ${file}`, () => {
    const source = readFileSync(path.join(installedPackagePath('glob', version), file));
    assert.equal(createHash('sha256').update(source).digest('hex'), sha256);
  });
}

for (const version of ['9.0.9', '10.2.5', '10.2.6']) {
  for (const format of ['commonjs', 'esm']) {
    test(`minimatch ${version} ${format} keeps escaped filenames literal`, async () => {
      const module = await import(
        pathToFileURL(
          path.join(installedPackagePath('minimatch', version), 'dist', format, 'index.js'),
        ).href
      );
      const { escape, minimatch } = module;
      for (const options of [{}, { windowsPathsNoEscape: true }]) {
        assert.equal(minimatch('!secret.txt', escape('!secret.txt', options), options), true);
        assert.equal(minimatch('other.txt', escape('!secret.txt', options), options), false);
        assert.equal(minimatch('#notes.md', escape('#notes.md', options), options), true);
        assert.equal(minimatch('other.md', escape('#notes.md', options), options), false);
      }
      for (const suffix of [
        '',
        Array.from({ length: 6400 }, (_, i) => String.fromCharCode(0xe000 + i)).join(''),
      ]) {
        const pattern = escape('x\\*' + suffix) + '.{js,ts}';
        assert.equal(minimatch('x\\*' + suffix + '.js', pattern), true);
        assert.equal(minimatch('x\\anything' + suffix + '.js', pattern), false);
        const options = { windowsPathsNoEscape: true, magicalBraces: true };
        const name = 'x{a,b}' + suffix;
        assert.equal(minimatch(name, escape(name, options), options), true);
        assert.equal(minimatch('xa' + suffix, escape(name, options), options), false);
      }
      assert.throws(
        () =>
          new module.Minimatch(Array(18).fill('**/../x/y').join('/'), {
            optimizationLevel: 2,
            braceExpandMax: 64,
          }),
        /too many patterns/,
      );
    });
  }
}

for (const format of ['commonjs', 'esm']) {
  test(`glob 13 ${format} bounds ignore expansions and preserves normal ignores`, async () => {
    const root = installedPackagePath('glob', '13.0.6');
    const { Ignore } = await import(
      pathToFileURL(path.join(root, 'dist', format, 'ignore.js')).href
    );
    const ignore = new Ignore(['**/*.log'], { platform: 'posix' });
    assert.equal(ignore.mmopts.braceExpandMax, 10000);
    assert.equal(ignore.relative[0].match('nested/record.log'), true);
    assert.equal(ignore.relative[0].match('nested/record.txt'), false);
    assert.throws(
      () => new Ignore([Array(18).fill('**/../x/y').join('/')], { platform: 'posix' }),
      /too many patterns/,
    );
  });
}

test('ESLint runs the reviewed cross-spawn release and can execute a normal child', () => {
  const require = createRequire(import.meta.url);
  const eslint = createRequire(require.resolve('eslint'));
  const spawn = eslint('cross-spawn');
  assert.equal(eslint('cross-spawn/package.json').version, '7.1.1');
  const child = spawn.sync(
    process.execPath,
    ['-e', 'process.stdout.write(process.argv[1])', 'quoted space & literal'],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0);
  assert.equal(child.stdout, 'quoted space & literal');
});
