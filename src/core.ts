import { readHistory, type Commit } from './git';

const groups = {
  breaking: 'Breaking Changes',
  feat: 'Features',
  fix: 'Fixes',
  perf: 'Performance',
  other: 'Other Changes',
} as const;

type Group = keyof typeof groups;
interface Change {
  group: Group;
  description: string;
  scope?: string;
}

function breakingFooters(body: string): string[] {
  const lines = body.trimEnd().split(/\r?\n/);
  const finalParagraph = lines.slice(lines.findLastIndex(line => line.trim() === '') + 1);
  const breaking = /^(?:BREAKING CHANGE|BREAKING-CHANGE):[^\S\r\n]+(\S[\s\S]*)$/;
  const trailer = /^[A-Za-z0-9-]+(?:: | #)/;
  if (!breaking.test(finalParagraph[0] ?? '') && !trailer.test(finalParagraph[0] ?? '')) return [];

  const descriptions: string[][] = [];
  let current: string[] | undefined;
  for (const line of finalParagraph) {
    const match = breaking.exec(line);
    if (match) {
      current = [match[1]];
      descriptions.push(current);
    } else if (trailer.test(line)) {
      current = undefined;
    } else if (current) {
      current.push(line);
    }
  }
  return descriptions.map(description => description.join(' ').trim().replace(/\s+/g, ' '));
}

function classify(commit: Commit): Change {
  const subject = commit.subject.trim();
  const header = /^([A-Za-z][A-Za-z0-9-]*)(?:\(([^()]+)\))?(!)?:[^\S\r\n]+(\S[\s\S]*)$/u.exec(subject);
  const footers = breakingFooters(commit.body);
  const scope = header?.[2];
  if (footers.length) return { group: 'breaking', description: footers.join(' / '), scope };
  if (header?.[3]) return { group: 'breaking', description: header[4], scope };

  const type = header?.[1].toLowerCase();
  const group = type === 'feat' || type === 'fix' || type === 'perf' ? type : 'other';
  return { group, scope, description: (header?.[4] ?? subject) || '(no subject)' };
}

function escapeMarkdown(value: string): string {
  // Escape inline syntax and prefixes that could start a nested block inside a bullet.
  return value.replace(/[\r\n]+/g, ' ')
    .replace(/[&<>@]|:(?=\/\/)/g, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', ':': '&#58;', '@': '&#64;',
    })[character]!)
    .replace(/[\\`*_{}\[\]#|~]/g, '\\$&')
    .replace(/^([-+]|\d{1,9}[.)])(?=[ \t]|$)/, prefix => prefix.replace(/[-+.)]/, '\\$&'))
    .replace(/\bwww\./gi, prefix => prefix.replace('.', '&#46;'));
}

function newestFirst(left: Commit, right: Commit): number {
  if (left.timestamp !== right.timestamp) return left.timestamp > right.timestamp ? -1 : 1;
  return left.oid < right.oid ? -1 : left.oid > right.oid ? 1 : 0;
}

export async function generateNotes(cwd: string, fromRef: string, toRef: string, version?: string) {
  const { root, from, to, commits } = await readHistory(cwd, fromRef, toRef);
  const bullets: Record<Group, string[]> = { breaking: [], feat: [], fix: [], perf: [], other: [] };

  for (const commit of commits.sort(newestFirst)) {
    const { group, description, scope } = classify(commit);
    const prefix = scope === undefined ? '' : '**' + escapeMarkdown(scope) + ':** ';
    bullets[group].push('- ' + prefix + escapeMarkdown(description) + ' (' + commit.oid.slice(0, 12) + ')');
  }

  const sections = (Object.keys(groups) as Group[])
    .filter(group => bullets[group].length)
    .map(group => '### ' + groups[group] + '\n\n' + bullets[group].join('\n'));
  const heading = version === undefined ? '## Unreleased' : '## [' + version + ']';
  const markdown = heading + '\n\n' + (sections.join('\n\n') || 'No changes.') + '\n';
  return { root, from, to, markdown, empty: commits.length === 0 };
}
