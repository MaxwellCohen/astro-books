#!/usr/bin/env node
// Decides whether one host (vercel, netlify or cloudflare) should deploy.
//
// Commit-message markers, case-insensitive, in the subject line or on a line
// of their own in the body (a marker mentioned inside a sentence is ignored):
//   [skip deploy]            no host deploys this commit
//   [skip vercel]            every host but Vercel deploys (lists work: [skip vercel, netlify])
//   [only cf]                only Cloudflare deploys (lists work: [only cf, netlify])
// Host names: vercel, netlify, cloudflare (aliases cf, workers).
// GitHub's own [skip ci] still skips every workflow, Netlify included.
//
// A host deploys when at least one commit since its last successful deploy
// touches app files and does not skip that host. Commits that only change docs,
// tests or feature-test specs never deploy.
//
// GitHub Actions:  node .github/scripts/deploy-gate.mjs <host>
//   Writes deploy=true|false to $GITHUB_OUTPUT. "Last successful deploy" is the
//   newest successful run of the calling workflow on this branch (a run that
//   decided to skip also counts, so skipped commits are not reconsidered).
//   FORCE=true (manual workflow_dispatch) always deploys.
// Vercel ignoreCommand:  node .github/scripts/deploy-gate.mjs vercel --vercel-ignore
//   Reads only $VERCEL_GIT_COMMIT_MESSAGE. Exit 0 skips the build, exit 1 builds.
import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import path from 'node:path';

const HOSTS = { vercel: 'vercel', netlify: 'netlify', cloudflare: 'cloudflare', cf: 'cloudflare', workers: 'cloudflare' };
const ALL = new Set(['deploy', 'deploys', 'all']);
// Paths that never need a deploy.
const IGNORED = [/\.md$/i, /^LICENSE/i, /^(tests|e2e|feature-tests|docs)\//, /(^|\/)playwright\.config\.[cm]?[jt]s$/];

const [hostArg, ...flags] = process.argv.slice(2);
const host = HOSTS[String(hostArg).toLowerCase()];
if (!host) {
  console.error(`usage: deploy-gate.mjs <vercel|netlify|cloudflare> [--vercel-ignore]`);
  process.exit(2);
}

/** Returns why `message` skips `host`, or null when it does not. */
const MARKER = /\[\s*(skip|only)\s+([a-z0-9 ,/+&-]+?)\s*\]/gi;

/** The parts of a message that may carry markers: the subject, and body lines that hold only markers. */
function markerText(message) {
  const [subject = '', ...body] = String(message).split('\n');
  return [subject, ...body.filter((l) => l.trim() && !l.replace(MARKER, '').trim())].join('\n');
}

export function skipReason(message, h = host) {
  for (const [, verb, list] of markerText(message).matchAll(MARKER)) {
    const words = list.toLowerCase().split(/[\s,/+&]+|\band\b/).filter(Boolean);
    if (verb.toLowerCase() === 'skip') {
      if (words.some((w) => ALL.has(w))) return `[skip ${list}]`;
      if (words.some((w) => HOSTS[w] === h)) return `[skip ${list}]`;
    } else {
      const named = words.map((w) => HOSTS[w]).filter(Boolean);
      if (named.length && !named.includes(h)) return `[only ${list}]`;
    }
  }
  return null;
}

if (flags.includes('--vercel-ignore')) {
  const why = skipReason(process.env.VERCEL_GIT_COMMIT_MESSAGE ?? '');
  console.log(why ? `deploy-gate: skipping Vercel build (${why})` : 'deploy-gate: building');
  process.exit(why ? 0 : 1);
}

const git = (...a) => execFileSync('git', a, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const tryGit = (...a) => { try { return git(...a); } catch { return null; } };

function output(deploy, why) {
  console.log(`deploy-gate: ${host} ${deploy ? 'DEPLOY' : 'SKIP'} — ${why}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `deploy=${deploy}\n`);
  process.exit(0);
}

async function lastDeployedSha() {
  const { GITHUB_TOKEN: token, GITHUB_REPOSITORY: repo, GITHUB_WORKFLOW_REF: ref, GITHUB_REF_NAME: branch, GITHUB_RUN_ID: runId } = process.env;
  if (!token || !repo || !ref || !branch) return null;
  const file = path.basename(ref.split('@')[0]);
  const url = `https://api.github.com/repos/${repo}/actions/workflows/${file}/runs?branch=${encodeURIComponent(branch)}&status=success&per_page=30`;
  const r = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' } });
  if (!r.ok) { console.log(`deploy-gate: could not list runs (HTTP ${r.status})`); return null; }
  const { workflow_runs: runs = [] } = await r.json();
  for (const run of runs) {
    if (String(run.id) === String(runId)) continue;
    if (tryGit('merge-base', '--is-ancestor', run.head_sha, 'HEAD') !== null) return run.head_sha;
  }
  return null;
}

if (process.env.FORCE === 'true') output(true, 'manual run');
const base = await lastDeployedSha();
if (!base) output(true, 'no earlier successful deploy found in the fetched history');
const commits = git('rev-list', '--reverse', `${base}..HEAD`).split('\n').filter(Boolean);
if (!commits.length) output(false, `nothing new since ${base.slice(0, 7)}`);
const deployers = [];
for (const c of commits) {
  const subject = git('log', '-1', '--format=%s', c);
  const why = skipReason(git('log', '-1', '--format=%B', c));
  const files = git('diff-tree', '--no-commit-id', '--name-only', '-r', '-m', '--root', c).split('\n').filter(Boolean);
  const app = files.filter((f) => !IGNORED.some((re) => re.test(f)));
  const verdict = why ? `skip ${why}` : files.length && !app.length ? 'skip (docs/tests only)' : 'deploy';
  console.log(`  ${c.slice(0, 7)} ${verdict.padEnd(28)} ${subject}`);
  if (verdict === 'deploy') deployers.push(c);
}
output(deployers.length > 0, `${deployers.length} of ${commits.length} commit(s) since ${base.slice(0, 7)} need ${host}`);
