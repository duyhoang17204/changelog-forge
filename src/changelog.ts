import { randomUUID } from 'node:crypto';
import {
  closeSync, constants, fchmodSync, fstatSync, lstatSync, openSync,
  readFileSync, renameSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { Parser } from 'commonmark';
import { normalizeVersion } from './version';

function readChangelog(path: string): { text: string; mode?: number } {
  const info = lstatSync(path, { throwIfNoEntry: false });
  if (!info) return { text: '' };
  if (!info.isFile()) throw new Error('Expected a regular file. Move the existing entry before retrying.');

  const file = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(file);
    if (!opened.isFile() || opened.ino !== info.ino || opened.dev !== info.dev) {
      throw new Error('The destination changed while opening it. Retry when it is stable.');
    }
    const bytes = readFileSync(file);
    try {
      return { text: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes), mode: opened.mode };
    } catch {
      throw new Error('Expected valid UTF-8. Convert the file before retrying.');
    }
  } finally {
    closeSync(file);
  }
}

function scanVersions(text: string, version: string) {
  const document = new Parser().parse(text);
  const lines = [...text.matchAll(/([^\r\n]*)(?:\r\n|\n|\r|$)/g)];
  const matches: string[] = [];
  let firstVersion: number | undefined;

  // Root headings identify release sections. Use source lines for version syntax and byte offsets.
  for (let node = document.firstChild; node; node = node.next) {
    if (node.type !== 'heading' || node.level !== 2) continue;
    const index = node.sourcepos[0][0] - 1;
    const line = lines[index];
    const heading = /^ {0,3}##[ \t]+(.+)$/.exec(line[1]);
    if (!heading) continue;
    const title = heading[1].replace(/[ \t]+#+[ \t]*$/, '').trim().replace(/ - \d{4}-\d{2}-\d{2}$/, '');
    const candidate = title.startsWith('[') && title.endsWith(']') ? title.slice(1, -1) : title;
    const normalized = normalizeVersion(candidate);
    if (normalized === undefined) continue;
    firstVersion ??= line.index;
    if (normalized === version) matches.push(lines[index + 1]?.[1] ?? '');
  }

  let fence: string | undefined;
  const last = document.lastChild;
  if (firstVersion === undefined && last?.type === 'code_block' && last.info !== null) {
    const start = last.sourcepos[0][0] - 1;
    const end = last.sourcepos[1][0] - 1;
    const opener = /^ {0,3}(`{3,}|~{3,})/.exec(lines[start][1])?.[1];
    const closer = /^ {0,3}(`{3,}|~{3,})[ \t]*$/.exec(lines[end][1])?.[1];
    if (opener && (start === end || !closer?.startsWith(opener))) fence = opener;
  }

  if (firstVersion === undefined && last?.type === 'html_block') {
    const html = last.literal?.trimStart() ?? '';
    if (html.startsWith('<!--') && !html.includes('-->')) {
      throw new Error('Cannot append a release inside an unclosed HTML comment. Close it before retrying.');
    }
    // Some other HTML blocks also run to EOF. Verify that an appended heading would be visible.
    if (new Parser().parse(text + '\n\n## 0.0.0\n').lastChild?.type !== 'heading') {
      throw new Error('Cannot append a release inside an unclosed HTML block. Close it before retrying.');
    }
  }
  return { firstVersion, matches, fence };
}

function insertSection(before: string, after: string, section: string, newline: string): string {
  if (!before) return section + (after ? newline : '') + after;

  // Add only the line breaks needed to separate the section from the existing text.
  const separator = /(?:^|[\r\n])[ \t]*(?:\r\n|\n|\r)$/.test(before.replace(/\r\n/g, '\n'))
    ? ''
    : /[\r\n]$/.test(before) ? newline : newline + newline;
  return before + separator + section + (after ? newline : '') + after;
}

function replaceChangelog(root: string, path: string, text: string, mode?: number): void {
  const temporary = join(root, '.CHANGELOG.md.' + randomUUID() + '.tmp');
  const targetMode = mode === undefined ? 0o666 & ~process.umask() : mode & 0o7777;
  const file = openSync(temporary, 'wx', 0o600);
  let renamed = false;
  try {
    try {
      writeFileSync(file, text, 'utf8');
      fchmodSync(file, targetMode);
    } finally {
      closeSync(file);
    }
    renameSync(temporary, path);
    renamed = true;
  } finally {
    if (!renamed) unlinkSync(temporary);
  }
}

export function writeChangelog(
  root: string, markdown: string, version: string, from: string, to: string,
): void {
  const path = join(root, 'CHANGELOG.md');
  const lock = path + '.lock';
  try {
    let owner: number;
    try {
      owner = openSync(lock, 'wx');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
        throw new Error('Write lock is held at ' + lock + '. Retry after the writer finishes.');
      }
      throw error;
    }
    try {
      const { text, mode } = readChangelog(path);
      const bom = text.startsWith('\uFEFF') ? '\uFEFF' : '';
      const existing = text.slice(bom.length);
      const { firstVersion, matches, fence } = scanVersions(existing, version);
      const marker = '<!-- changelog-forge range: ' + from + '..' + to + ' -->';
      if (matches.length > 0) {
        if (matches.length === 1 && matches[0] === marker) return;
        throw new Error('Version ' + version + ' conflicts with an existing heading. Check its range marker or choose another version.');
      }

      const newline = existing.match(/\r\n|\n|\r/)?.[0] ?? '\n';
      const section = markdown.replace('\n', '\n' + marker + '\n').replace(/\n/g, newline);
      const offset = firstVersion ?? existing.length;
      let before = existing.slice(0, offset) || (existing ? '' : '# Changelog');
      if (firstVersion === undefined && fence) {
        // Close a fence that ran to EOF so the new heading is visible on this run and the next.
        before += (/[\r\n]$/.test(before) ? '' : newline) + fence + newline;
      }
      const result = bom + insertSection(before, existing.slice(offset), section, newline);
      replaceChangelog(root, path, result, mode);
    } finally {
      try {
        closeSync(owner);
      } finally {
        unlinkSync(lock);
      }
    }
  } catch (error) {
    throw new Error('Cannot write ' + path + '. ' + (error as Error).message);
  }
}
