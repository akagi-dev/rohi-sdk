const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const devices = [
  { firmware: 'altruist-urban', title: 'Altruist Urban', target: 'esp32c3', chip: 'ESP32-C3' },
  { firmware: 'altruist-urban', title: 'Altruist Urban', target: 'esp32c6', chip: 'ESP32-C6' },
  { firmware: 'altruist-insight', title: 'Altruist Insight', target: 'esp32c6', chip: 'ESP32-C6' },
].map(device => ({ ...device, filename: `${device.firmware}-${device.target}.bin` }));
const names = [...devices.map(device => device.filename), 'SHA256SUMS', 'manifest.json'];
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
const marker = '<!-- nightly-publication:';
const stagingTag = 'nightly-staging';

async function optional(fn) {
  try {
    return (await fn()).data;
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
}

async function state(github, context) {
  const repo = context.repo;
  const master = (await github.rest.repos.getBranch({ ...repo, branch: 'master' })).data.commit.sha;
  const ref = await optional(() => github.rest.git.getRef({ ...repo, ref: 'tags/nightly' }));
  const tag = ref && (await github.rest.repos.getCommit({ ...repo, ref: 'tags/nightly' })).data.sha;
  let release = await optional(() => github.rest.repos.getReleaseByTag({ ...repo, tag: 'nightly' }));
  if (!release) {
    const releases = await github.paginate(github.rest.repos.listReleases, { ...repo, per_page: 100 });
    release = releases.find(item => item.tag_name === 'nightly') ||
      releases.find(item => item.tag_name === stagingTag && item.draft) || null;
  }
  return { master, tag, release };
}

async function isComplete(github, context, current) {
  const { release, tag } = current;
  if (!release || release.draft || !release.prerelease || tag !== context.sha) return false;
  const match = (release.body || '').match(/<!-- nightly-publication:([A-Za-z0-9+/=]+) -->/);
  if (!match) return false;
  let published;
  try {
    published = JSON.parse(Buffer.from(match[1], 'base64').toString('utf8'));
  } catch {
    return false;
  }
  if (published.sha !== context.sha || !published.digests) return false;
  const assets = await github.paginate(github.rest.repos.listReleaseAssets, {
    ...context.repo, release_id: release.id, per_page: 100,
  });
  return assets.length === names.length && names.every(name => {
    const asset = assets.find(item => item.name === name);
    return asset && asset.state === 'uploaded' &&
      /^[0-9a-f]{64}$/.test(published.digests[name] || '') &&
      asset.digest === `sha256:${published.digests[name]}`;
  });
}

async function eligible(github, context, current) {
  if (current.master !== context.sha) {
    console.log('Skipping: this run is no longer the master tip');
    return false;
  }
  if (current.release && !current.release.prerelease) {
    throw new Error('Refusing to modify a stable release named nightly');
  }
  if (current.tag && current.tag !== context.sha) {
    const comparison = await github.rest.repos.compareCommitsWithBasehead({
      ...context.repo, basehead: `${current.tag}...${context.sha}`,
    });
    if (comparison.data.status !== 'ahead') {
      throw new Error('Refusing to move nightly backwards or across divergent history');
    }
  }
  return true;
}

async function shouldBuild(github, context) {
  const current = await state(github, context);
  return await eligible(github, context, current) && !await isComplete(github, context, current);
}

function packageFiles(directory, sha, timestamp, runUrl) {
  const artifacts = devices.map(({ firmware, target, filename }) => {
    const data = fs.readFileSync(path.join(directory, filename));
    if (!data.length) throw new Error(`Empty firmware image: ${filename}`);
    return { firmware, target, filename, size: data.length, sha256: digest(data) };
  });
  const checksums = artifacts.map(a => `${a.sha256}  ${a.filename}\n`).join('');
  const manifest = { commit: sha, built_at: timestamp, workflow_run: runUrl, artifacts };
  fs.writeFileSync(path.join(directory, 'SHA256SUMS'), checksums);
  fs.writeFileSync(path.join(directory, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return Object.fromEntries(names.map(name => [name, digest(fs.readFileSync(path.join(directory, name)))]));
}

function releaseBody({ sha, timestamp, runUrl, commitUrl, artifacts }) {
  const kib = size => `${(size / 1024).toFixed(0)} KiB`;
  const rows = devices.map(device => {
    const artifact = artifacts.find(item => item.filename === device.filename);
    return `| ${device.title} | ${device.chip} | \`${device.filename}\` | ${kib(artifact.size)} | \`${artifact.sha256.slice(0, 12)}\` |`;
  });
  return [
    '> **Unsigned development build.** Not signed and not an OTA-compatible artifact (see #29). No hardware verification is implied.',
    '', '## Images', '',
    '| Device | Chip | File | Size | SHA-256 |', '| --- | --- | --- | --- | --- |', ...rows,
    '', 'Each image is a merged flash image (bootloader, partition table and application) for its own device and chip.',
    '', '## Flashing', '',
    '1. Download the image for your device and chip, plus `SHA256SUMS`.',
    '2. Verify it: `sha256sum -c --ignore-missing SHA256SUMS`.',
    '3. Connect the board over USB and write the image at address `0x0` with [espflash](https://github.com/esp-rs/espflash): `espflash write-bin 0x0 <file>.bin`.',
    '4. Watch the log: `espflash monitor`.',
    '', '> [!WARNING]', '> Flashing overwrites the whole flash layout, including existing configuration, identity and logs. Images are not interchangeable between devices or chips.',
    '', '## Build', '',
    `- Commit: [\`${sha.slice(0, 12)}\`](${commitUrl})`, `- Built at (UTC): ${timestamp}`, `- Workflow run: ${runUrl}`,
    '- Details: `manifest.json` records sizes and SHA-256 digests.',
  ].join('\n');
}

async function publish(github, context, directory) {
  const repo = context.repo;
  let current = await state(github, context);
  if (!await eligible(github, context, current) || await isComplete(github, context, current)) return;
  const timestamp = new Date().toISOString();
  const runUrl = `${context.serverUrl}/${repo.owner}/${repo.repo}/actions/runs/${context.runId}`;
  const digests = packageFiles(directory, context.sha, timestamp, runUrl);
  const { artifacts } = JSON.parse(fs.readFileSync(path.join(directory, 'manifest.json'), 'utf8'));
  const body = releaseBody({
    sha: context.sha, timestamp, runUrl, artifacts,
    commitUrl: `${context.serverUrl}/${repo.owner}/${repo.repo}/commit/${context.sha}`,
  });

  let release = current.release;
  if (release) {
    release = (await github.rest.repos.updateRelease({
      ...repo, release_id: release.id, draft: true, prerelease: true,
      tag_name: current.tag ? release.tag_name : stagingTag,
      name: 'Nightly', body, target_commitish: 'master', make_latest: 'false',
    })).data;
  } else {
    release = (await github.rest.repos.createRelease({
      ...repo, tag_name: stagingTag, target_commitish: context.sha,
      name: 'Nightly', body, draft: true, prerelease: true, make_latest: 'false',
    })).data;
  }
  const assets = await github.paginate(github.rest.repos.listReleaseAssets, {
    ...repo, release_id: release.id, per_page: 100,
  });
  for (const asset of assets) {
    await github.rest.repos.deleteReleaseAsset({ ...repo, asset_id: asset.id });
  }
  for (const name of names) {
    const data = fs.readFileSync(path.join(directory, name));
    const uploaded = (await github.rest.repos.uploadReleaseAsset({
      ...repo, release_id: release.id, name, data,
      headers: { 'content-type': 'application/octet-stream', 'content-length': data.length },
    })).data;
    if (uploaded.state !== 'uploaded' || uploaded.digest !== `sha256:${digests[name]}`) {
      throw new Error(`Upload verification failed: ${name}`);
    }
  }

  current = await state(github, context);
  if (!await eligible(github, context, current)) {
    throw new Error('Master changed during publication');
  }
  const completion = Buffer.from(JSON.stringify({ sha: context.sha, digests })).toString('base64');
  const finalBody = `${body}\n\n${marker}${completion} -->`;
  if (!await isComplete(github, context, {
    tag: context.sha, release: { ...release, body: finalBody, draft: false, prerelease: true },
  })) {
    throw new Error('Release assets changed before publication');
  }
  if (current.tag !== context.sha) {
    if (current.tag) {
      await github.rest.git.updateRef({ ...repo, ref: 'tags/nightly', sha: context.sha, force: true });
    } else {
      await github.rest.git.createRef({ ...repo, ref: 'refs/tags/nightly', sha: context.sha });
    }
  }
  current = await state(github, context);
  if (!await eligible(github, context, current) || current.tag !== context.sha) {
    throw new Error('Nightly tag or master changed before publication');
  }
  await github.rest.repos.updateRelease({
    ...repo, release_id: release.id, tag_name: 'nightly', name: 'Nightly', body: finalBody,
    draft: false, prerelease: true, target_commitish: 'master', make_latest: 'false',
  });
  if (release.tag_name === stagingTag) {
    await optional(() => github.rest.git.deleteRef({ ...repo, ref: `tags/${stagingTag}` }));
  }
}

module.exports = { shouldBuild, publish, packageFiles, releaseBody, isComplete };
