import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

// Exercise the actual tag selection, without a registry, credentials or a Docker daemon.
const workflow = readFileSync(new URL('../.github/workflows/publish-dedicated-agent.yml', import.meta.url), 'utf8');
const script = workflow.split('id: tags\n')[1].split('run: |\n')[1].split('\n      - name:')[0].replace(/^          /gm, '');
const sha = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
const image = 'ghcr.io/voxelum/xmcl-dedicated-agent';
const branch = 'refs/heads/fix/isolated';
const main = 'refs/heads/main';

function resolveTags(t, overrides) {
  const dir = mkdtempSync(join(tmpdir(), 'agent-publish-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const output = join(dir, 'output');
  writeFileSync(output, '');
  const result = spawnSync('bash', ['-c', script], {
    env: { PATH: process.env.PATH, GITHUB_SHA: sha, GITHUB_REF: branch, GITHUB_EVENT_NAME: 'workflow_dispatch',
      STAGING_SHA: sha, INPUT_TAG: '', GITHUB_OUTPUT: output, ...overrides },
  });
  assert.ifError(result.error);
  return { status: result.status, output: readFileSync(output, 'utf8') };
}

test('staging dispatch publishes exactly one SHA-pinned staging tag', t => {
  assert.deepEqual(resolveTags(t, {}), { status: 0, output: `tags=${image}:staging-${sha}\n` });
  assert.match(workflow, /^          STAGING_SHA: \$\{\{ inputs\.staging_sha \}\}$/m);
  assert.match(workflow, /^          INPUT_TAG: \$\{\{ inputs\.tag \}\}$/m);
  // No second publish step or literal production tag outside the guarded shell.
  assert.equal(workflow.match(/uses: docker\/build-push-action@/g)?.length, 1);
  assert.deepEqual(workflow.match(/^\s*tags:.*$/gm)?.map(line => line.trim()), ['tags: ${{ steps.tags.outputs.tags }}']);
});

test('tag selection fails closed on mismatched refs, inputs or checkout', t => {
  for (const inputs of [
    { GITHUB_REF: main }, { GITHUB_REF: 'refs/tags/main' }, { GITHUB_EVENT_NAME: 'push' },
    { INPUT_TAG: 'latest' }, { STAGING_SHA: '' }, { STAGING_SHA: 'deadbeef' },
    { GITHUB_SHA: 'a'.repeat(40), STAGING_SHA: 'a'.repeat(40) },
    { GITHUB_REF: main, STAGING_SHA: '', INPUT_TAG: `staging-${sha}` },
    { GITHUB_REF: main, STAGING_SHA: '', INPUT_TAG: 'foo\nEOF\ntags=other' },
  ]) {
    const { status, output } = resolveTags(t, inputs);
    assert.notEqual(status, 0);
    assert.equal(output, '');
  }
});

test('main push retains the existing production tags', t => {
  assert.deepEqual(resolveTags(t, { GITHUB_REF: main, GITHUB_EVENT_NAME: 'push', STAGING_SHA: '' }), {
    status: 0, output: `tags<<EOF\n${image}:latest\n${image}:sha-${sha}\nEOF\n`,
  });
});
