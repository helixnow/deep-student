import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { classifyChanges, fullCI, releaseContext, releaseFiles, validateRelease } from './ci-policy.mjs';

function git(...args) {
  return execFileSync('git', args, { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
}

function snapshot(rev) {
  return Object.fromEntries(releaseFiles.map((path) => {
    const text = git('show', `${rev}:${path}`);
    return [path, path.endsWith('.json') ? JSON.parse(text) : text];
  }));
}

const { GITHUB_EVENT_NAME: event, GITHUB_REF: ref, GITHUB_REPOSITORY: repository } = process.env;
const payload = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
const pr = payload.pull_request;
const release = releaseContext({ event, ref, repository, pr, subject: payload.head_commit?.message });
// PR checkout is the synthetic merge. Push comparisons cover every commit in the push.
const base = event === 'pull_request' ? pr.base.sha : event === 'push' ? payload.before : 'origin/main';
const metadata = () => ({ base: snapshot(base), head: snapshot('HEAD') });

function classify() {
  if (event === 'workflow_dispatch' && !release) return fullCI;
  try {
    // No paginated file API or rename ambiguity. A truncated record cannot grant a skip.
    const diff = git('diff', '--name-only', '--no-renames', '-z', base, 'HEAD', '--');
    const files = diff.split('\0');
    const complete = files.pop() === '';
    return classifyChanges({ files, complete, release, metadata: release ? metadata() : undefined });
  } catch (error) {
    console.warn('Cannot determine changed paths, running full CI:', error.message);
    return fullCI;
  }
}

if (process.argv[2] === '--check-release') {
  if (release && event !== 'push') {
    const data = metadata();
    const tags = git('ls-remote', '--tags', '--refs', 'origin').trim().split('\n');
    validateRelease(data, new Set(tags.map((line) => line.split('\t')[1])));
    console.log('Validated release PR metadata and tag availability');
  }
} else {
  const { mode, providerContract } = classify();
  console.log({ mode, providerContract });
  appendFileSync(process.env.GITHUB_OUTPUT, `mode=${mode}\nprovider-contract=${providerContract}\n`);
}
