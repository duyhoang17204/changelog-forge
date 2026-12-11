#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { generateNotes } from './core';
import { writeChangelog } from './changelog';
import { normalizeVersion } from './version';

const usage = [
  'Usage:',
  '  changelog-forge --from <revision> --to <revision>',
  '  changelog-forge --from <revision> --to <revision> --write --release-version <semver>',
  '  changelog-forge --help',
].join('\n') + '\n';

async function main(args: string[]): Promise<void> {
  if (args.length === 1 && args[0] === '--help') {
    process.stdout.write(usage);
    return;
  }

  let from: string;
  let to: string;
  let version: string | undefined;
  try {
    const { values, tokens } = parseArgs({
      args,
      tokens: true,
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        write: { type: 'boolean' },
        'release-version': { type: 'string' },
      },
    });
    const seen = new Set<string>();
    for (const token of tokens) {
      if (token.kind !== 'option') throw new Error('Unexpected argument ' + token.kind + '.');
      if (seen.has(token.name)) throw new Error('Repeated option --' + token.name + '.');
      seen.add(token.name);
    }
    if (!values.from?.trim()) throw new Error('--from requires a non-empty revision.');
    if (!values.to?.trim()) throw new Error('--to requires a non-empty revision.');
    from = values.from;
    to = values.to;

    const rawVersion = values['release-version'];
    if (Boolean(values.write) !== (rawVersion !== undefined)) {
      throw new Error('--write and --release-version must be used together.');
    }
    if (rawVersion !== undefined) {
      version = normalizeVersion(rawVersion);
      if (!version) throw new Error('--release-version requires a SemVer 2.0.0 version.');
    }
  } catch (error) {
    process.stderr.write((error as Error).message + '\n' + usage);
    process.exitCode = 2;
    return;
  }

  const notes = await generateNotes(process.cwd(), from, to, version);
  if (version !== undefined && !notes.empty) {
    writeChangelog(notes.root, notes.markdown, version, notes.from, notes.to);
  }
  process.stdout.write(notes.markdown);
}

main(process.argv.slice(2)).catch((error: Error) => {
  process.stderr.write(error.message + '\n');
  process.exitCode = 1;
});
