const assert = require('node:assert/strict');
const { execFile, execFileSync, spawnSync } = require('node:child_process');
const {
  chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync,
  readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync,
} = require('node:fs');
const { devNull, tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { pathToFileURL } = require('node:url');
const { test } = require('node:test');

const cli = resolve(__dirname, '../dist/cli.js');
const metadata = readFileSync(resolve(__dirname, '../action.yml'), 'utf8');
const action = resolve(__dirname, '..', /^  main: (\S+)$/m.exec(metadata)[1]);
const env = { ...process.env, GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_NOSYSTEM: '1' };
const writeArgs = ['--write', '--release-version'];
const refs = (from, to) => ['--from', from, '--to', to];

function workspace(t) {
  const dir = mkdtempSync(join(tmpdir(), 'changelog-forge-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(dir, args, extraEnv) {
  return execFileSync('git', args, { cwd: dir, env: { ...env, ...extraEnv }, encoding: 'utf8' }).trim();
}

function commit(dir, subject, second, body) {
  const date = '2025-01-01T00:00:' + String(second).padStart(2, '0') + 'Z';
  const args = ['commit', '--quiet', '--allow-empty', '--allow-empty-message', '-m', subject];
  if (body !== undefined) args.push('-m', body);
  git(dir, args, { GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date });
  return git(dir, ['rev-parse', 'HEAD']);
}

function fixture(t) {
  const dir = workspace(t);
  git(dir, ['init', '--quiet', '--initial-branch=main', '--object-format=sha1']);
  git(dir, ['config', 'user.name', 'Changelog Forge']);
  git(dir, ['config', 'user.email', 'fixture@example.invalid']);
  writeFileSync(join(dir, 'seed.txt'), 'fixture\n');
  git(dir, ['add', 'seed.txt']);
  const base = commit(dir, 'chore: seed demo', 0);
  git(dir, ['tag', '-a', 'v1.2.0', '-m', 'Previous release', base]);
  return { dir, base, changelog: join(dir, 'CHANGELOG.md') };
}

function standardFixture(t) {
  const repo = fixture(t);
  const { dir } = repo;
  const feature = commit(dir, 'feat(cli): preview notes', 1);
  const fix = commit(dir, 'fix: trim whitespace', 2);
  const bang = commit(dir, 'feat(cli)!: rename the preview flag', 3);
  const plain = commit(dir, 'Refresh demo fixtures', 4);
  git(dir, ['checkout', '--quiet', '-b', 'side', 'v1.2.0']);
  const perf = commit(dir, 'perf: batch history reads', 5);
  const footer = commit(dir, 'docs: update migration example', 6, 'BREAKING CHANGE: remove the legacy flag');
  git(dir, ['checkout', '--quiet', 'main']);
  git(dir, ['merge', '--quiet', '--no-ff', '-m', 'feat: merge demo branch',
    '-m', 'BREAKING CHANGE: this merge must be excluded', 'side'], {
    GIT_AUTHOR_DATE: '2025-01-01T00:00:07Z', GIT_COMMITTER_DATE: '2025-01-01T00:00:07Z',
  });
  const tip = git(dir, ['rev-parse', 'HEAD']);
  git(dir, ['tag', 'v1.3.0', tip]);
  const expected = [
    '## Unreleased', '',
    '### Breaking Changes', '',
    bullet('remove the legacy flag', footer),
    bullet('**cli:** rename the preview flag', bang), '',
    '### Features', '', bullet('**cli:** preview notes', feature), '',
    '### Fixes', '', bullet('trim whitespace', fix), '',
    '### Performance', '', bullet('batch history reads', perf), '',
    '### Other Changes', '', bullet('Refresh demo fixtures', plain), '',
  ].join('\n');
  return { ...repo, tip, plain, perf, footer, expected };
}

function bullet(text, oid) {
  return '- ' + text + ' (' + oid.slice(0, 12) + ')';
}

function runCLI(cwd, args, extraEnv, nodeArgs = []) {
  const result = spawnSync(process.execPath, [...nodeArgs, cli, ...args], { cwd, env: { ...env, ...extraEnv }, encoding: 'utf8' });
  assert.ifError(result.error);
  return result;
}

function ok(result) {
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.equal(result.stderr, '');
  return result.stdout;
}

function fails(result, status, message) {
  assert.equal(result.status, status, result.stderr || result.stdout);
  assert.equal(result.stdout, '');
  assert.match(result.stderr, message);
}

function noWriteArtifacts(dir) {
  assert.deepEqual(readdirSync(dir).filter(name => name.endsWith('.lock') || name.endsWith('.tmp')), []);
}

function runAction(t, dir, from, to, initial = '') {
  const standalone = workspace(t);
  const artifact = join(standalone, 'action.js');
  copyFileSync(action, artifact);
  const output = join(standalone, 'output');
  writeFileSync(output, initial);
  const result = spawnSync(process.execPath, [artifact], {
    cwd: standalone,
    env: { ...env, INPUT_FROM: from ?? '', INPUT_TO: to ?? '', GITHUB_WORKSPACE: dir, GITHUB_OUTPUT: output },
    encoding: 'utf8',
  });
  assert.ifError(result.error);
  return { result, output: readFileSync(output, 'utf8') };
}

function readStepOutput(output) {
  const lines = output.split('\n');
  const delimiter = /^markdown<<(.+)$/.exec(lines.shift())[1];
  assert.equal(lines.pop(), '');
  assert.equal(lines.pop(), delimiter);
  assert.ok(!lines.includes(delimiter));
  return lines.join('\n');
}

test('preview matches the full merge fixture and leaves the worktree untouched', t => {
  const { dir, changelog, expected } = standardFixture(t);
  const output = ok(runCLI(dir, refs('v1.2.0', 'v1.3.0')));
  assert.equal(output, expected);
  assert.equal(existsSync(changelog), false);
  assert.equal(git(dir, ['status', '--porcelain']), '');
  if (process.env.CHANGELOG_FORGE_DEMO === '1') t.diagnostic('CLI stdout:\n' + output);
});

test('classifies headers and trailers and uses hash for timestamp ties', t => {
  const { dir, base } = fixture(t);
  const upper = commit(dir, 'FIX(Scope): keep an exclamation!', 1);
  const chore = commit(dir, 'chore: tidy log', 2);
  const fake = commit(dir, 'feat: ignore footer in body', 3,
    'BREAKING CHANGE: fake\n\nThis is normal prose.\nBREAKING-CHANGE: also fake');
  const both = commit(dir, 'fix(API)!: superseded header', 4,
    'Reviewed-by: someone\nBREAKING-CHANGE: new   protocol\n  with continuation\nRefs #42\nBREAKING CHANGE: remove flags');
  const normal = commit(dir, 'ordinary title', 5, 'BREAKING CHANGE: migration needed');
  const malformed = commit(dir, 'feat!:missing space', 6);
  const empty = commit(dir, '', 7);
  const tied = [
    ['one', commit(dir, 'fix: one', 8)],
    ['two', commit(dir, 'fix: two', 8)],
  ].sort((left, right) => left[1] < right[1] ? -1 : 1);

  assert.equal(ok(runCLI(dir, refs(base, 'HEAD'))), [
    '## Unreleased', '', '### Breaking Changes', '',
    bullet('migration needed', normal),
    bullet('**API:** new protocol with continuation / remove flags', both), '',
    '### Features', '', bullet('ignore footer in body', fake), '',
    '### Fixes', '', ...tied.map(([value, oid]) => bullet(value, oid)),
    bullet('**Scope:** keep an exclamation!', upper), '',
    '### Other Changes', '', bullet('(no subject)', empty),
    bullet('feat!:missing space', malformed), bullet('tidy log', chore), '',
  ].join('\n'));
});

test('escapes commit text so Markdown and HTML syntax stays literal', t => {
  const { dir, base } = fixture(t);
  const special = commit(dir, 'feat(*box*): [label](target) <b> & **strong** `code` \\ slash | ~~', 1);
  const nested = commit(dir, 'fix: 1. nested list', 2);
  const footer = commit(dir, 'docs: escape footer', 3, 'BREAKING CHANGE: <script>   *literal*');
  const markdown = ok(runCLI(dir, refs(base, 'HEAD')));
  assert.ok(markdown.includes(bullet('**\\*box\\*:** \\[label\\](target) &lt;b&gt; &amp; \\*\\*strong\\*\\* \\`code\\` \\\\ slash \\| \\~\\~', special)));
  assert.ok(markdown.includes(bullet('1\\. nested list', nested)));
  assert.ok(markdown.includes(bullet('&lt;script&gt; \\*literal\\*', footer)));
});

test('escapes bare list markers before appending the commit hash', t => {
  const { dir, base } = fixture(t);
  const markers = [
    ['-', '\\-'], ['+', '\\+'], ['1.', '1\\.'], ['1)', '1\\)'],
  ].map(([value, escaped], index) => {
    const oid = commit(dir, 'feat: ' + value, index + 1);
    return bullet(escaped, oid);
  });
  const ordinary = commit(dir, 'feat: keep normal text', 5);
  assert.equal(ok(runCLI(dir, refs(base, 'HEAD'))), [
    '## Unreleased', '', '### Features', '',
    bullet('keep normal text', ordinary), ...markers.reverse(), '',
  ].join('\n'));
});

test('uses set subtraction for divergent refs and resolves a single revision expression', t => {
  const { dir, base, plain, perf, footer } = standardFixture(t);
  assert.equal(ok(runCLI(dir, refs(plain, 'side'))), [
    '## Unreleased', '', '### Breaking Changes', '', bullet('remove the legacy flag', footer),
    '', '### Performance', '', bullet('batch history reads', perf), '',
  ].join('\n'));
  assert.equal(ok(runCLI(dir, refs('HEAD~1', plain))), '## Unreleased\n\nNo changes.\n');
  assert.equal(ok(runCLI(dir, refs(':/Refresh demo fixtures', plain))), '## Unreleased\n\nNo changes.\n');
  assert.equal(ok(runCLI(dir, refs('HEAD', base))), '## Unreleased\n\nNo changes.\n');
});

test('handles help and invalid options before accessing Git', t => {
  const dir = workspace(t);
  assert.match(ok(runCLI(dir, ['--help'])), /^Usage:/);
  const good = refs('HEAD', 'HEAD');
  for (const [args, message] of [
    [[], /--from/], [['--from', 'HEAD'], /--to/], [refs('', 'HEAD'), /--from/],
    [[...good, '--from=HEAD'], /Repeated option --from/],
    [[...good, '--write', '--write'], /Repeated option --write/],
    [[...good, '--bogus'], /--bogus/], [[...good, 'extra'], /extra/],
    [['--from'], /--from/], [['--from', '--to', 'HEAD'], /--from/],
    [[...good, '--'], /Unexpected argument/], [[...good, '--write=true'], /--write/],
    [[...good, '--write'], /used together/], [[...good, '--release-version', '1.0.0'], /used together/],
    ...['01.0.0', '1.0', 'V1.0.0', '1.0.0-01', '1.0.0+', ' 1.0.0', '1.0.0\n']
      .map(value => [[...good, ...writeArgs, value], /SemVer/]),
  ]) {
    const result = runCLI(dir, args);
    fails(result, 2, message);
    assert.match(result.stderr, /Usage:/);
  }
});

test('reports missing refs, non-commit refs, missing Git, and invalid worktree', t => {
  const { dir, base, changelog } = fixture(t);
  const blob = git(dir, ['rev-parse', 'HEAD:seed.txt']);
  writeFileSync(changelog, '# Original\r\n');
  const before = readFileSync(changelog);
  fails(runCLI(dir, [...refs('missing', base), ...writeArgs, '1.0.0']), 1, /from revision "missing"/);
  fails(runCLI(dir, [...refs(base, blob), ...writeArgs, '1.0.0']), 1, /to revision/);
  fails(runCLI(dir, ['--from=--help', '--to', base]), 1, /from revision "--help"/);
  fails(runCLI(dir, refs(base, base), { PATH: workspace(t) }), 1, /Git 2\.45\+ is on PATH/);
  fails(runCLI(workspace(t), refs('HEAD', 'HEAD')), 1, /Git worktree/);
  assert.deepEqual(readFileSync(changelog), before);
  noWriteArtifacts(dir);
});

test('rejects a shallow checkout even when both refs resolve', t => {
  const { dir } = standardFixture(t);
  const shallow = workspace(t);
  git(shallow, ['clone', '--quiet', '--depth=1', pathToFileURL(dir).href, '.']);
  assert.ok(git(shallow, ['rev-parse', '--verify', 'HEAD^{commit}']));
  const changelog = join(shallow, 'CHANGELOG.md');
  writeFileSync(changelog, 'untouched');
  fails(runCLI(shallow, [...refs('HEAD', 'HEAD'), ...writeArgs, '1.0.0']), 1, /git fetch --unshallow --tags/);
  assert.equal(readFileSync(changelog, 'utf8'), 'untouched');
  noWriteArtifacts(shallow);
});

test('an empty range skips reading and writing the changelog', t => {
  const { dir, changelog } = fixture(t);
  const args = [...refs('HEAD', 'HEAD'), ...writeArgs, 'v1.0.0'];
  assert.equal(ok(runCLI(dir, args)), '## [1.0.0]\n\nNo changes.\n');
  assert.equal(existsSync(changelog), false);
  mkdirSync(changelog);
  assert.equal(ok(runCLI(dir, args)), '## [1.0.0]\n\nNo changes.\n');
  assert.ok(lstatSync(changelog).isDirectory());
  noWriteArtifacts(dir);
});

test('writes from a subdirectory and skips the same range resolved using different ref names', t => {
  const { dir, base, tip, changelog, expected } = standardFixture(t);
  const child = join(dir, 'packages', 'nested');
  mkdirSync(child, { recursive: true });
  const stdout = ok(runCLI(child, [...refs('v1.2.0', 'v1.3.0'), ...writeArgs, 'v1.3.0']));
  assert.equal(stdout, expected.replace('## Unreleased', '## [1.3.0]'));
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const initial = '# Changelog\n\n' + stdout.replace('\n', '\n' + marker + '\n');
  assert.equal(readFileSync(changelog, 'utf8'), initial);

  const past = new Date('2025-02-01T00:00:00Z');
  utimesSync(changelog, past, past);
  const mtime = statSync(changelog).mtimeMs;
  assert.equal(ok(runCLI(dir, [...refs(base, tip), ...writeArgs, '1.3.0'])), stdout);
  assert.equal(readFileSync(changelog, 'utf8'), initial);
  assert.equal(statSync(changelog).mtimeMs, mtime);
  assert.equal(existsSync(join(child, 'CHANGELOG.md')), false);
  fails(runCLI(dir, [...refs(base, 'HEAD~1'), ...writeArgs, '1.3.0']), 1, /Version 1\.3\.0 conflicts/);
  assert.equal(readFileSync(changelog, 'utf8'), initial);
  assert.equal(statSync(changelog).mtimeMs, mtime);
  noWriteArtifacts(dir);
});

test('inserts before the first visible version and preserves BOM, CRLF, permissions and old contents', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'feat: support a new mode', 1);
  const intro = '\uFEFF# Log\r\n\r\n## Unreleased\r\n\r\n~~~markdown\r\n## [v1.3.0-rc.1+12]\r\n~~~~\r\n\r\n';
  const history = '  ## v1.2.0 - 2025-01-01 ##\r\n\r\nhistorical text';
  writeFileSync(changelog, intro + history);
  chmodSync(changelog, 0o640);
  const stdout = ok(runCLI(dir, [...refs(base, tip), ...writeArgs, 'v1.3.0-rc.1+12']));
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const section = stdout.replace('\n', '\n' + marker + '\n').replace(/\n/g, '\r\n');
  assert.equal(readFileSync(changelog, 'utf8'), intro + section + '\r\n' + history);
  if (process.platform !== 'win32') assert.equal(statSync(changelog).mode & 0o777, 0o640);
  noWriteArtifacts(dir);
});

test('ignores commented version headings and preserves comment and fence bytes', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: keep comments intact', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  for (const [hidden, visible] of [['1.3.0', '1.2.0'], ['1.2.0', '1.1.0']]) {
    const before = [
      '# Changelog', '', '<!-- ## [1.3.0] -->', '',
      '~~~markdown', '<!--', '## [1.3.0]', '~~~', '',
      '<!--', '## [' + hidden + ']', '~~~', 'Private historical notes', '-->', '', '',
    ].join('\n');
    const after = '## [' + visible + ']\n\nVisible historical notes\n';
    writeFileSync(changelog, before + after);
    const preview = ok(runCLI(dir, args));
    const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
    const section = preview.replace('\n', '\n' + marker + '\n');
    const expected = Buffer.from(before + section + '\n' + after);
    assert.deepEqual(readFileSync(changelog), expected);
    assert.equal(ok(runCLI(dir, args)), preview);
    assert.deepEqual(readFileSync(changelog), expected);
    noWriteArtifacts(dir);
  }
});

test('declines an append inside an unclosed comment and allows an earlier visible insertion', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'feat: keep release headings visible', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  const comment = '<!-- private notes\n## [1.3.0]\nUnclosed comment\n';
  const original = '# Changelog\n\n' + comment;
  writeFileSync(changelog, original);
  fails(runCLI(dir, args), 1, /unclosed HTML comment/);
  assert.deepEqual(readFileSync(changelog), Buffer.from(original));
  noWriteArtifacts(dir);

  const intro = '# Changelog\n\n';
  const history = '## [1.2.0]\n\n' + comment;
  writeFileSync(changelog, intro + history);
  const preview = ok(runCLI(dir, args));
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const expected = intro + preview.replace('\n', '\n' + marker + '\n') + '\n' + history;
  assert.equal(readFileSync(changelog, 'utf8'), expected);
  assert.equal(ok(runCLI(dir, args)), preview);
  assert.equal(readFileSync(changelog, 'utf8'), expected);
  noWriteArtifacts(dir);
});

test('treats comment delimiters in code, escapes and stray closers as text', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: ignore literal comment delimiters', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const history = '## [1.2.0]\n\nhistorical text\n';
  for (const [name, intro] of [
    ['code span', '# Changelog\n\nStart a comment with `<!--`.\n\n'],
    ['code span before the closer', 'Use `<!--` first.\n\nEnd with `-->`.\n\n'],
    ['longer code span', 'Write ``<!-- ` -->`` here and ```<!--``` there.\n\n'],
    ['code span over two lines', 'Write `<!--\nstill code` safely.\n\n'],
    ['code span after a real comment', '<!-- note -->\n\nUse `<!--` here.\n\n'],
    ['unmatched backtick', 'A stray ` mark <!-- never closed in this paragraph.\n\n'],
    ['indented code', 'Example:\n\n    <!-- comment\n\n'],
    ['indented code with a tab', 'Example:\n\n\t<!-- comment\n\n'],
    ['escaped opener', 'Write \\<!-- literally.\n\n'],
    ['stray closer', 'Arrow --> text and `-->`.\n\n'],
    ['opener in a heading', '### Using <!--\n\n'],
    ['inline comment that does not close in its paragraph', 'text <!-- not a comment\n\n'],
    ['complete empty comment', '<!-->\n\nUse `<!--` here.\n\n'],
  ]) {
    for (const tail of [history, '']) {
      writeFileSync(changelog, intro + tail);
      const preview = ok(runCLI(dir, args));
      const section = preview.replace('\n', '\n' + marker + '\n');
      const written = readFileSync(changelog, 'utf8');
      const expected = tail ? intro + section + '\n' + tail : null;
      if (expected !== null) assert.equal(written, expected, name);
      else assert.ok(written.startsWith(intro) && written.endsWith(section), name);
      assert.equal(written.match(/^## \[1\.3\.0\]$/gm)?.length, 1, name);
      assert.equal(ok(runCLI(dir, args)), preview, name);
      assert.equal(readFileSync(changelog, 'utf8'), written, name);
      noWriteArtifacts(dir);
    }
  }
});

test('finds an existing version heading even when code mentions comment delimiters', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'feat: avoid a duplicate release', 1);
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  const existing = '# Changelog\n\nStart comments with `<!--`.\n\n## [1.3.0]\n' + marker +
    '\n\n- recorded\n\n## [1.2.0]\n\nEnd comments with `-->`.\n';
  writeFileSync(changelog, existing);
  const time = new Date('2025-02-01T00:00:00Z');
  utimesSync(changelog, time, time);
  const mtime = statSync(changelog).mtimeMs;
  const preview = ok(runCLI(dir, args));
  assert.match(preview, /^## \[1\.3\.0\]\n/);
  assert.equal(readFileSync(changelog, 'utf8'), existing);
  assert.equal(statSync(changelog).mtimeMs, mtime);
  noWriteArtifacts(dir);

  const stale = existing.replace(marker, '<!-- changelog-forge range: other..range -->');
  writeFileSync(changelog, stale);
  fails(runCLI(dir, args), 1, /Version 1\.3\.0 conflicts/);
  assert.equal(readFileSync(changelog, 'utf8'), stale);
  noWriteArtifacts(dir);
});

test('recognizes release headings after Markdown lists and block quotes', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: respect Markdown containers', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  const heading = '## [1.3.0]';
  const originalTail = heading + '\n\nExisting release\n';
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  for (const intro of [
    '- Item\n\n      <!--\n\n',
    '- ~~~\n  <!--\n  ' + heading + '\n  ~~~\n\n',
    '> <!--\n> hidden inside the quote\n\n',
    '- A ``long code span\n  <!-- with a ` inside``.\n\n',
    '- Item\n\n  ' + heading + '\n\n  Nested heading belongs to the list.\n\n',
  ]) {
    const original = intro + originalTail;
    writeFileSync(changelog, original);
    fails(runCLI(dir, args), 1, /Version 1\.3\.0 conflicts/);
    assert.deepEqual(readFileSync(changelog), Buffer.from(original));

    const history = '## [1.2.0]\n\nExisting release\n';
    writeFileSync(changelog, intro + history);
    const notes = ok(runCLI(dir, args));
    const section = notes.replace('\n', '\n' + marker + '\n');
    assert.deepEqual(readFileSync(changelog), Buffer.from(intro + section + '\n' + history));
    noWriteArtifacts(dir);
  }
});

test('still hides headings inside real comments around code spans', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: respect real comments', 1);
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  const history = '## [1.2.0]\n\nhistorical text\n';
  for (const comment of [
    '<!--\n## [1.3.0]\n`still inside`\n-->\n',
    '<!-- `## [1.3.0]` -->\n<!--\n## [1.3.0]\n-->\n',
    'Text before <!-- inline\nnote -->\n<!--\n## [1.3.0]\n-->\n',
    '<!-- a `\n## [1.3.0]\n-->\n',
  ]) {
    const intro = '# Changelog\n\n' + comment + '\n';
    writeFileSync(changelog, intro + history);
    const preview = ok(runCLI(dir, args));
    const section = preview.replace('\n', '\n' + marker + '\n');
    const written = readFileSync(changelog, 'utf8');
    assert.equal(written, intro + section + '\n' + history, comment);
    assert.equal(ok(runCLI(dir, args)), preview);
    assert.equal(readFileSync(changelog, 'utf8'), written);
    noWriteArtifacts(dir);
  }

  const unclosed = '# Changelog\n\nUse `<!--` here.\n\n<!-- really open\n## [1.3.0]\n';
  writeFileSync(changelog, unclosed);
  fails(runCLI(dir, args), 1, /unclosed HTML comment/);
  assert.equal(readFileSync(changelog, 'utf8'), unclosed);
  noWriteArtifacts(dir);
});

test('keeps temporary changelog bytes private through the write and applies the target mode before rename', {
  skip: process.platform === 'win32',
}, t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: keep permissions private during writes', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.3.0'];
  const probe = join(workspace(t), 'write-mode-probe.cjs');
  writeFileSync(probe, [
    "const assert = require('node:assert/strict');",
    "const fs = require('node:fs');",
    'const { writeFileSync, renameSync } = fs;',
    'process.umask(0o022);',
    'let checkedWrite = false;',
    'fs.writeFileSync = function (fd, data, options) {',
    "  if (typeof fd !== 'number') return writeFileSync(fd, data, options);",
    '  assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);',
    '  writeFileSync(fd, data, options);',
    '  assert.equal(fs.fstatSync(fd).mode & 0o777, 0o600);',
    '  checkedWrite = true;',
    '};',
    'fs.renameSync = function (from, to) {',
    '  assert.equal(checkedWrite, true);',
    '  assert.equal(fs.statSync(from).mode & 0o777, Number(process.env.TEST_CHANGELOG_MODE));',
    '  renameSync(from, to);',
    '};',
  ].join('\n'));

  writeFileSync(changelog, 'Existing text\n');
  chmodSync(changelog, 0o600);
  ok(runCLI(dir, args, { TEST_CHANGELOG_MODE: '0o600' }, ['--require', probe]));
  assert.equal(statSync(changelog).mode & 0o777, 0o600);
  noWriteArtifacts(dir);

  rmSync(changelog);
  ok(runCLI(dir, args, { TEST_CHANGELOG_MODE: '0o644' }, ['--require', probe]));
  assert.equal(statSync(changelog).mode & 0o777, 0o644);
  noWriteArtifacts(dir);
});

test('appends when there are no release headings and handles an empty file', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: keep intro', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.0.0'];
  writeFileSync(changelog, '');
  ok(runCLI(dir, args));
  assert.match(readFileSync(changelog, 'utf8'), /^# Changelog\n\n## \[1\.0\.0\]/);
  for (const intro of ['# History\n\nintro', '# History\n\n~~~markdown\n## [1.0.0]']) {
    writeFileSync(changelog, intro);
    ok(runCLI(dir, args));
    const written = readFileSync(changelog, 'utf8');
    assert.ok(written.startsWith(intro));
    assert.match(written, /\n\n## \[1\.0\.0\]\n<!-- changelog-forge range:/);
    ok(runCLI(dir, args));
    assert.equal(readFileSync(changelog, 'utf8'), written);
  }
});

test('rejects historical conflicts, malformed markers, and duplicate headings without changing bytes', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'feat: add a mode', 1);
  const marker = '<!-- changelog-forge range: ' + base + '..' + tip + ' -->';
  const args = [...refs(base, tip), ...writeArgs, '1.0.0'];
  for (const original of [
    '## [v1.0.0] - 2025-01-01\n\nmanual entry',
    '## 1.0.0\n<!-- changelog-forge range: invalid -->',
    '## [1.0.0]\n' + marker + '\n\n## v1.0.0\n' + marker,
  ]) {
    writeFileSync(changelog, original);
    fails(runCLI(dir, args), 1, /Version 1\.0\.0 conflicts/);
    assert.deepEqual(readFileSync(changelog), Buffer.from(original));
    noWriteArtifacts(dir);
  }
});

test('rejects symlinks, directories, invalid UTF-8 and a held lock', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'feat: avoid unsafe destinations', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.0.0'];
  const linked = join(dir, 'linked.md');
  writeFileSync(linked, 'original');
  symlinkSync(linked, changelog);
  ok(runCLI(dir, refs(base, tip)));
  fails(runCLI(dir, args), 1, /regular file/);
  assert.ok(lstatSync(changelog).isSymbolicLink());
  assert.equal(readFileSync(linked, 'utf8'), 'original');
  rmSync(changelog);
  mkdirSync(changelog);
  fails(runCLI(dir, args), 1, /regular file/);
  assert.ok(lstatSync(changelog).isDirectory());
  rmSync(changelog, { recursive: true });

  const invalid = Buffer.from([0xc3, 0x28]);
  writeFileSync(changelog, invalid);
  fails(runCLI(dir, args), 1, /valid UTF-8/);
  assert.deepEqual(readFileSync(changelog), invalid);
  noWriteArtifacts(dir);

  const lock = changelog + '.lock';
  writeFileSync(lock, 'owned by another writer');
  fails(runCLI(dir, args), 1, /Write lock is held/);
  assert.deepEqual(readFileSync(changelog), invalid);
  assert.equal(readFileSync(lock, 'utf8'), 'owned by another writer');
});

test('a failed atomic rename preserves the original and removes the lock and temporary file', t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'fix: preserve old bytes', 1);
  const original = Buffer.from('# Changelog\r\n\r\nExisting text.');
  writeFileSync(changelog, original);
  const fault = join(workspace(t), 'rename-fault.cjs');
  writeFileSync(fault, "require('node:fs').renameSync = () => { throw new Error('simulated rename failure'); };\n");
  const result = runCLI(dir, [...refs(base, tip), ...writeArgs, '1.0.0'], undefined, ['--require', fault]);
  fails(result, 1, /CHANGELOG\.md.*simulated rename failure/);
  assert.deepEqual(readFileSync(changelog), original);
  noWriteArtifacts(dir);
});

test('concurrent writes leave exactly one section and permit a retry', async t => {
  const { dir, base, changelog } = fixture(t);
  const tip = commit(dir, 'feat: serialize release writers', 1);
  const args = [...refs(base, tip), ...writeArgs, '1.0.0'];
  const start = () => new Promise(resolve => {
    execFile(process.execPath, [cli, ...args], { cwd: dir, env }, (error, stdout, stderr) => {
      resolve({ status: error?.code ?? 0, stdout, stderr });
    });
  });
  const outcomes = await Promise.all([start(), start()]);
  assert.ok(outcomes.some(outcome => outcome.status === 0));
  for (const outcome of outcomes) {
    if (outcome.status === 0) ok(outcome);
    else fails(outcome, 1, /Write lock is held/);
  }
  const written = readFileSync(changelog, 'utf8');
  assert.equal(written.match(/^## \[1\.0\.0\]$/gm)?.length, 1);
  ok(runCLI(dir, args));
  assert.equal(readFileSync(changelog, 'utf8'), written);
  noWriteArtifacts(dir);
});

test('the standalone Action returns the CLI Markdown byte for byte, including an empty range', t => {
  const { dir, base, tip, changelog, expected } = standardFixture(t);
  writeFileSync(changelog, 'original\n');
  for (const [from, to] of [[base, tip], [tip, tip]]) {
    const { result, output } = runAction(t, dir, from, to);
    assert.equal(ok(result), '');
    const markdown = readStepOutput(output);
    assert.equal(markdown, ok(runCLI(dir, refs(from, to))));
    assert.equal(markdown, from === to ? '## Unreleased\n\nNo changes.\n' : expected);
    if (from !== to && process.env.CHANGELOG_FORGE_DEMO === '1') t.diagnostic('Action markdown:\n' + markdown);
  }
  assert.equal(readFileSync(changelog, 'utf8'), 'original\n');
  noWriteArtifacts(dir);
});

test('the Action fails without setting an output when input is missing or a ref is invalid', t => {
  const { dir, base, changelog } = fixture(t);
  writeFileSync(changelog, 'original\n');
  for (const [from, to, message] of [
    [undefined, base, /required input: from/], [base, '', /required input: to/],
    [base, 'missing', /to revision "missing"/],
  ]) {
    const { result, output } = runAction(t, dir, from, to, 'existing=unchanged\n');
    assert.equal(result.status, 1);
    assert.equal(result.stderr, '');
    assert.match(result.stdout, /^::error::[^\n]+\n$/);
    assert.match(result.stdout, message);
    assert.equal(output, 'existing=unchanged\n');
  }
  assert.equal(readFileSync(changelog, 'utf8'), 'original\n');
});
