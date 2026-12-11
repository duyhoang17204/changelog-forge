import { randomUUID } from 'node:crypto';
import { appendFileSync } from 'node:fs';
import { generateNotes } from './core';

async function main(): Promise<void> {
  const from = process.env.INPUT_FROM;
  const to = process.env.INPUT_TO;
  const workspace = process.env.GITHUB_WORKSPACE;
  const output = process.env.GITHUB_OUTPUT;
  if (!from?.trim()) throw new Error('Missing required input: from.');
  if (!to?.trim()) throw new Error('Missing required input: to.');
  if (!workspace) throw new Error('GITHUB_WORKSPACE is required.');
  if (!output) throw new Error('GITHUB_OUTPUT is required.');

  const { markdown } = await generateNotes(workspace, from, to);
  const lines = new Set(markdown.split(/\r?\n/));
  let delimiter: string;
  do {
    delimiter = 'changelog_forge_' + randomUUID();
  } while (lines.has(delimiter));

  // The newline before the delimiter is consumed by the runner. Keep the Markdown's final LF too.
  appendFileSync(output, 'markdown<<' + delimiter + '\n' + markdown + '\n' + delimiter + '\n', 'utf8');
}

main().catch((error: Error) => {
  const message = error.message.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  process.stdout.write('::error::' + message + '\n');
  process.exitCode = 1;
});
