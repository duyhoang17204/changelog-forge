import { spawn } from 'node:child_process';

export interface Commit {
  oid: string;
  timestamp: bigint;
  subject: string;
  body: string;
}

interface History {
  root: string;
  from: string;
  to: string;
  commits: Commit[];
}

function git(cwd: string, args: string[], context: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['--no-pager', '--no-lazy-fetch', ...args], {
      cwd,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    child.stdout.on('data', (chunk: Buffer) => stdout.push(chunk));
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    child.on('error', (error: NodeJS.ErrnoException) => {
      const detail = error.code === 'ENOENT'
        ? 'Ensure Git 2.45+ is on PATH and the working directory exists.'
        : error.message;
      reject(new Error(context + ' ' + detail));
    });
    child.on('close', (code, signal) => {
      if (code === 0) {
        resolve(Buffer.concat(stdout).toString('utf8'));
        return;
      }
      const detail = Buffer.concat(stderr).toString('utf8').trim() || 'Git exited with ' + (signal ?? code) + '.';
      reject(new Error(context + ' ' + detail));
    });
  });
}

const oidPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;

async function resolveCommit(cwd: string, endpoint: 'from' | 'to', revision: string): Promise<string> {
  const context = 'Cannot resolve ' + endpoint + ' revision ' + JSON.stringify(revision)
    + ' to a local commit. Check the ref and fetch missing refs or tags before retrying.';
  const verify = ['rev-parse', '--verify', '--end-of-options'];
  // A colon expression can consume the suffix as part of a path or message search.
  // Resolve the expression first and then peel the immutable object ID as a commit.
  let expression = revision;
  if (revision.includes(':')) {
    expression = (await git(cwd, [...verify, revision], context)).trim();
    if (!oidPattern.test(expression)) throw new Error(context);
  }
  const oid = (await git(cwd, [...verify, expression + '^{commit}'], context)).trim();
  if (!oidPattern.test(oid)) throw new Error(context);
  return oid;
}

export async function readHistory(cwd: string, fromRef: string, toRef: string): Promise<History> {
  const location = await git(cwd, ['rev-parse', '--show-toplevel'],
    'Cannot find the Git worktree. Run inside a checkout using Git 2.45 or later.');
  const root = location.replace(/\n$/, '');
  const shallow = await git(root, ['rev-parse', '--is-shallow-repository'],
    'Cannot determine whether the Git checkout has full history.');
  if (shallow.trim() === 'true') {
    throw new Error('Shallow checkout. Run git fetch --unshallow --tags, or use fetch-depth: 0 in actions/checkout.');
  }

  const from = await resolveCommit(cwd, 'from', fromRef);
  const to = await resolveCommit(cwd, 'to', toRef);
  const records = await git(root, [
    'log', '-z', '--no-merges', '--no-show-signature', '--no-notes', '--no-decorate',
    '--no-color', '--no-patch', '--no-follow', '--encoding=UTF-8',
    '--format=%H%x00%ct%x00%s%x00%b', from + '..' + to, '--',
  ], 'Cannot read Git history for ' + from + '..' + to + '.');

  const fields = records.split('\0');
  const terminator = fields.pop();
  if (terminator !== '' || fields.length % 4 !== 0) {
    throw new Error('Git returned an unexpected commit record for ' + from + '..' + to + '.');
  }

  const commits: Commit[] = [];
  for (let index = 0; index < fields.length; index += 4) {
    const [oid, timestamp, subject, body] = fields.slice(index, index + 4);
    commits.push({ oid, timestamp: BigInt(timestamp), subject, body });
  }
  return { root, from, to, commits };
}
