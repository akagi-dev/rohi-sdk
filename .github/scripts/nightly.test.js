const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const nightly = require('./nightly');

const sha = 'a'.repeat(40);
const old = 'b'.repeat(40);
const context = { sha, repo: { owner: 'owner', repo: 'repo' }, serverUrl: 'https://github.com', runId: 123 };
const hash = data => crypto.createHash('sha256').update(data).digest('hex');
const missing = () => { const error = new Error('not found'); error.status = 404; throw error; };

function fixture() {
  const state = { master: sha, tag: old, tags: {}, release: null, assets: [], calls: [], comparison: 'ahead' };
  const releaseTag = options => {
    const ref = `tags/${options.tag_name}`;
    const target = options.target_commitish === 'master' ? state.master : options.target_commitish;
    if (ref === 'tags/nightly') state.tag ||= target;
    else state.tags[ref] ||= target;
  };
  const api = {
    rest: {
      git: {
        getRef: async ({ ref }) => (ref === 'tags/nightly' ? state.tag : state.tags[ref])
          ? { data: {} } : missing(),
        updateRef: async ({ sha }) => { state.calls.push('tag'); state.tag = sha; },
        createRef: async ({ sha }) => { state.calls.push('tag'); state.tag = sha; },
        deleteRef: async ({ ref }) => {
          state.calls.push(`delete:${ref}`);
          if (!state.tags[ref]) missing();
          delete state.tags[ref];
          return { data: {} };
        },
      },
      repos: {
        getBranch: async () => ({ data: { commit: { sha: state.master } } }),
        getCommit: async () => ({ data: { sha: state.tag } }),
        getReleaseByTag: async ({ tag }) => state.release && state.release.tag_name === tag && !state.release.draft
          ? { data: { ...state.release } } : missing(),
        listReleases: () => {},
        compareCommitsWithBasehead: async () => ({ data: { status: state.comparison } }),
        createRelease: async options => {
          state.calls.push('create');
          state.release = { id: 1, ...options };
          releaseTag(state.release);
          return { data: { ...state.release } };
        },
        updateRelease: async options => {
          state.calls.push(options.draft ? 'draft' : 'publish');
          Object.assign(state.release, options);
          releaseTag(state.release);
          return { data: { ...state.release } };
        },
        listReleaseAssets: () => {},
        deleteReleaseAsset: async ({ asset_id }) => {
          state.calls.push('delete');
          state.assets = state.assets.filter(a => a.id !== asset_id);
        },
        uploadReleaseAsset: async ({ name, data }) => {
          state.calls.push(`upload:${name}`);
          const asset = { id: state.calls.length, name, state: 'uploaded', digest: `sha256:${hash(data)}` };
          state.assets.push(asset);
          return { data: asset };
        },
      },
    },
    paginate: async method => method === api.rest.repos.listReleases
      ? state.release ? [{ ...state.release }] : []
      : [...state.assets],
  };
  return { state, api };
}

function images(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nightly-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  for (const name of ['altruist-urban-esp32c3', 'altruist-urban-esp32c6', 'altruist-insight-esp32c6']) {
    fs.writeFileSync(path.join(dir, `${name}.bin`), `image ${name}`);
  }
  return dir;
}

test('nightly image paths match the profiles and targets of their build aliases', () => {
  const root = path.join(__dirname, '../..');
  const workflow = fs.readFileSync(path.join(root, '.github/workflows/nightly.yml'), 'utf8');
  const config = fs.readFileSync(path.join(root, '.cargo/config.toml'), 'utf8');
  const entries = [...workflow.matchAll(/^\s+- firmware: (\S+)\n\s+chip: (\S+)\n\s+build: (\S+)\n\s+target: (\S+)\n\s+profile: (\S+)/gm)];
  assert.equal(entries.length, 3);
  for (const [, firmware, chip, build, target, profile] of entries) {
    const alias = config.match(new RegExp(`^${build} = "([^"]+)"$`, 'm'));
    assert.ok(alias, `missing alias ${build}`);
    assert.ok(alias[1].includes(`--profile ${profile} `), `${firmware}/${chip}: profile mismatch`);
    assert.ok(alias[1].includes(`--target ${target}`), `${firmware}/${chip}: target mismatch`);
  }
});

test('publication replaces assets, records hashes, and skips only complete releases', async t => {
  const dir = images(t);
  const { state, api } = fixture();
  state.release = { id: 1, tag_name: 'nightly', prerelease: true, draft: false, body: 'old' };
  state.assets = [{ id: 100, name: 'stale.bin' }];
  assert.equal(await nightly.shouldBuild(api, context), true);
  await nightly.publish(api, context, dir);
  assert.equal(state.tag, sha);
  assert.equal(state.release.draft, false);
  assert.equal(state.release.prerelease, true);
  assert.equal(state.release.make_latest, 'false');
  assert.equal(state.release.target_commitish, 'master');
  assert.deepEqual(state.calls.slice(0, 2), ['draft', 'delete']);
  assert.equal(state.calls.at(-1), 'publish');
  assert.equal(state.assets.length, 5);
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json')));
  assert.equal(manifest.commit, sha);
  assert.deepEqual(manifest.artifacts.map(a => [a.firmware, a.target]), [
    ['altruist-urban', 'esp32c3'], ['altruist-urban', 'esp32c6'], ['altruist-insight', 'esp32c6'],
  ]);
  for (const artifact of manifest.artifacts) {
    const data = fs.readFileSync(path.join(dir, artifact.filename));
    assert.equal(artifact.size, data.length);
    assert.equal(artifact.sha256, hash(data));
  }
  assert.equal(await nightly.shouldBuild(api, context), false);
  const body = state.release.body;
  for (const artifact of manifest.artifacts) assert.ok(body.includes(`| \`${artifact.filename}\` |`));
  assert.ok(body.includes('espflash write-bin 0x0'));
  assert.ok(body.includes('sha256sum -c --ignore-missing SHA256SUMS'));
  assert.ok(body.includes(`https://github.com/owner/repo/commit/${sha}`));
  assert.ok(body.includes('https://github.com/owner/repo/actions/runs/123'));
  state.assets[0].digest = `sha256:${'0'.repeat(64)}`;
  assert.equal(await nightly.shouldBuild(api, context), true);
  state.release.draft = true;
  assert.equal(await nightly.shouldBuild(api, context), true);
});

test('failed upload leaves a draft and a retry replaces partial assets', async t => {
  const dir = images(t);
  const { state, api } = fixture();
  const upload = api.rest.repos.uploadReleaseAsset;
  api.rest.repos.uploadReleaseAsset = async options => {
    if (options.name === 'SHA256SUMS') throw new Error('upload failed');
    return upload(options);
  };
  await assert.rejects(nightly.publish(api, context, dir), /upload failed/);
  assert.equal(state.release.draft, true);
  assert.equal(state.tag, old);
  assert.equal(await nightly.shouldBuild(api, context), true);
  api.rest.repos.uploadReleaseAsset = upload;
  await nightly.publish(api, context, dir);
  assert.equal(await nightly.shouldBuild(api, context), false);
});

for (const failure of ['upload', 'digest', 'asset set']) {
  test(`first publication keeps nightly absent on ${failure} failure and resumes the staged draft`, async t => {
    const dir = images(t);
    const { state, api } = fixture();
    state.tag = null;
    const upload = api.rest.repos.uploadReleaseAsset;
    api.rest.repos.uploadReleaseAsset = async options => {
      if (failure === 'upload') throw new Error('upload failed');
      const result = await upload(options);
      if (failure === 'digest') result.data.digest = `sha256:${'0'.repeat(64)}`;
      if (failure === 'asset set' && options.name === 'manifest.json') state.assets.pop();
      return result;
    };
    await assert.rejects(nightly.publish(api, context, dir), /upload failed|Upload verification failed|Release assets changed/);
    assert.equal(state.tag, null);
    assert.equal(state.release.draft, true);
    assert.equal(state.release.tag_name, 'nightly-staging');
    assert.equal(state.tags['tags/nightly-staging'], sha);
    assert.equal(await nightly.shouldBuild(api, context), true);
    api.rest.repos.uploadReleaseAsset = upload;
    await nightly.publish(api, context, dir);
    assert.equal(state.calls.filter(call => call === 'create').length, 1);
    assert.equal(state.tag, sha);
    assert.equal(state.release.tag_name, 'nightly');
    assert.deepEqual(state.tags, {});
    assert.equal(await nightly.shouldBuild(api, context), false);
  });
}

test('a legacy nightly draft without a tag is staged before uploading', async t => {
  const dir = images(t);
  const { state, api } = fixture();
  state.tag = null;
  state.release = { id: 1, tag_name: 'nightly', prerelease: true, draft: true };
  api.rest.repos.uploadReleaseAsset = async () => { throw new Error('upload failed'); };
  await assert.rejects(nightly.publish(api, context, dir), /upload failed/);
  assert.equal(state.tag, null);
  assert.equal(state.release.tag_name, 'nightly-staging');
  assert.equal(state.calls.includes('create'), false);
  assert.equal(await nightly.shouldBuild(api, context), true);
});

test('stale, backwards, divergent and stable releases cannot be published', async t => {
  const dir = images(t);
  const { state, api } = fixture();
  state.master = old;
  assert.equal(await nightly.shouldBuild(api, context), false);
  await nightly.publish(api, context, dir);
  assert.deepEqual(state.calls, []);
  state.master = sha;
  for (const comparison of ['behind', 'diverged']) {
    state.comparison = comparison;
    await assert.rejects(nightly.publish(api, context, dir), /Refusing to move/);
  }
  state.comparison = 'ahead';
  state.release = { id: 1, tag_name: 'nightly', prerelease: false, draft: false };
  await assert.rejects(nightly.publish(api, context, dir), /stable release/);
  assert.deepEqual(state.calls, []);
});

test('master advancing during upload leaves the release as a retryable draft', async t => {
  const dir = images(t);
  const { state, api } = fixture();
  const upload = api.rest.repos.uploadReleaseAsset;
  api.rest.repos.uploadReleaseAsset = async options => {
    const result = await upload(options);
    if (options.name === 'manifest.json') state.master = old;
    return result;
  };
  await assert.rejects(nightly.publish(api, context, dir), /Master changed during publication/);
  assert.equal(state.release.draft, true);
  assert.equal(state.tag, old);
  assert.equal(state.calls.includes('publish'), false);
});

test('the release body lists every image and a flashing guide', () => {
  const artifacts = ['altruist-urban-esp32c3', 'altruist-urban-esp32c6', 'altruist-insight-esp32c6'].map(name => ({
    filename: `${name}.bin`, size: 2048, sha256: 'ab'.repeat(32),
  }));
  const body = nightly.releaseBody({
    sha, timestamp: '2026-01-01T00:00:00.000Z', runUrl: 'run-url', commitUrl: 'commit-url', artifacts,
  });
  assert.equal(body.match(/^\| (Altruist Urban|Altruist Insight) \|/gm).length, 3);
  assert.ok(body.includes('| Altruist Insight | ESP32-C6 | `altruist-insight-esp32c6.bin` | 2 KiB | `abababababab` |'));
  assert.ok(body.includes('## Flashing'));
  assert.ok(!body.includes('nightly-publication'));
});

test('missing or empty images fail before changing the release', async t => {
  const dir = images(t);
  const { state, api } = fixture();
  fs.writeFileSync(path.join(dir, 'altruist-urban-esp32c6.bin'), '');
  await assert.rejects(nightly.publish(api, context, dir), /Empty firmware image/);
  assert.deepEqual(state.calls, []);
});
