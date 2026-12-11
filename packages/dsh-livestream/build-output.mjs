import { constants } from 'node:fs';
import { createHash } from 'node:crypto';
import { lstat, open, readdir, realpath, rm } from 'node:fs/promises';
import path from 'node:path';

// Identity is fixed to the historical output and is never read from configuration.
const previousNativeFiles = Object.freeze([
  { name: 'registration-native', size: 57996370, sha256: '154145d18732e0a1823d91be611dcff55bdda36ac46c1fce7c3354748d9e94c4', mode: 0o500 },
  { name: 'NOTICE.md', size: 704, sha256: 'e8e819f6f4a35bb0020c3d7dd64d31e6f75118752a26719a891641d37310060b', mode: 0o400 },
  { name: 'UPSTREAM-LICENSE', size: 1084, sha256: 'c969fc7e3af68e6bf40b0d8dd9c3dcc377eb685a2139535b203b39fdcad739ee', mode: 0o400 },
]);

async function verifyPreviousFile(file, expected) {
  if (await realpath(file) !== file) throw new Error('previous native asset path is not canonical');
  const original = await lstat(file);
  if (!original.isFile()) throw new Error('previous native asset is not a regular file');
  // A path replaced after lstat must not block open before the FD checks below.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = await handle.stat();
    if (!before.isFile() || before.uid !== process.getuid?.() || before.nlink !== 1 ||
        before.size !== expected.size || (before.mode & 0o7777) !== expected.mode ||
        original.dev !== before.dev || original.ino !== before.ino) {
      throw new Error('previous native asset identity is invalid');
    }
    const bytes = await handle.readFile();
    const after = await handle.stat();
    const current = await lstat(file);
    if (bytes.length !== expected.size || createHash('sha256').update(bytes).digest('hex') !== expected.sha256 ||
        before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs ||
        current.dev !== before.dev || current.ino !== before.ino) {
      throw new Error('previous native asset digest or identity changed');
    }
  } finally {
    await handle.close();
  }
}

async function removeRecognizedOutput(outputRoot, files) {
  const directory = path.join(outputRoot, 'nativeCli');
  let original;
  try {
    original = await lstat(directory);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (!original) {
    await rm(outputRoot, { recursive: true, force: true });
    return;
  }
  if (!original.isDirectory() || original.isSymbolicLink() || original.uid !== process.getuid?.() ||
      (original.mode & 0o7777) !== 0o500 || await realpath(directory) !== directory) {
    throw new Error('previous native asset directory is not owned output');
  }
  const members = await readdir(directory);
  if (JSON.stringify(members.sort()) !== JSON.stringify(files.map(item => item.name).sort())) {
    throw new Error('previous native asset members changed');
  }
  for (const item of files) await verifyPreviousFile(path.join(directory, item.name), item);
  const handle = await open(directory, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const current = await handle.stat();
    const atPath = await lstat(directory);
    if (!current.isDirectory() || current.uid !== process.getuid?.() ||
        (current.mode & 0o7777) !== 0o500 || current.dev !== original.dev ||
        current.ino !== original.ino || atPath.dev !== current.dev || atPath.ino !== current.ino) {
      throw new Error('previous native asset directory identity changed');
    }
    await handle.chmod(0o700);
    try {
      await rm(outputRoot, { recursive: true, force: true });
    } catch (error) {
      await handle.chmod(0o500).catch(() => {});
      throw error;
    }
  } finally {
    await handle.close();
  }
}

export async function removePreviousOutput(outputRoot) {
  await removeRecognizedOutput(outputRoot, previousNativeFiles);
}

// Test-only seam accepts small fixture descriptors; production never calls it.
export async function removePreviousOutputFixture(outputRoot, fixtureFiles) {
  await removeRecognizedOutput(outputRoot, fixtureFiles);
}
