import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { installedPackagePath } from '../installed-dependency-paths.mjs';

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
  assert.equal(eslint('cross-spawn/package.json').version, '7.1.0');
  const child = spawn.sync(
    process.execPath,
    ['-e', 'process.stdout.write(process.argv[1])', 'quoted space & literal'],
    { encoding: 'utf8' },
  );
  assert.equal(child.status, 0);
  assert.equal(child.stdout, 'quoted space & literal');
});
