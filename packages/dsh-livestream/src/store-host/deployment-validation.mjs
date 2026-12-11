// Restricted Linux deployment profile: local accounts, no extended ACLs, and
// one service-owned, non-writable lock directory per host group.
import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { CoordinationError } from './coordination-error.mjs';

const fail = (message) => { throw new CoordinationError('coordination_unavailable', message); };
const allowedFs = new Set(['ext4', 'xfs', 'btrfs', 'tmpfs']);
const decodeMount = (value) => value.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8)));

function localMount(file) {
  const mounts = readFileSync('/proc/self/mountinfo', 'utf8').trim().split('\n').map((line) => {
    const [left, right] = line.split(' - ');
    const fields = left.split(' '), after = right.split(' ');
    return { device: fields[2], root: decodeMount(fields[3]), point: decodeMount(fields[4]), type: after[0] };
  });
  const match = mounts.filter((m) => file === m.point || file.startsWith(m.point === '/' ? '/' : `${m.point}/`)).sort((a, b) => b.point.length - a.point.length)[0];
  if (!match || !allowedFs.has(match.type) || match.root !== '/' || mounts.filter((m) => m.device === match.device).length !== 1) fail('filesystem mount is not a uniquely mounted local filesystem');
}

function noAcl(file) {
  let output;
  try { output = execFileSync('/usr/bin/getfacl', ['-cpn', '--absolute-names', '--', file], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', LC_ALL: 'C' }, maxBuffer: 16384, timeout: 1000 }); }
  catch { fail('cannot verify effective ACL (install /usr/bin/getfacl)'); }
  const lines = output.trim().split('\n');
  if (lines.length !== 3 || !/^user::[rwx-]{3}$/.test(lines[0]) || !/^group::[rwx-]{3}$/.test(lines[1]) || !/^other::[rwx-]{3}$/.test(lines[2])) fail('extended or default ACL is not supported');
}

function checkedPath(file, serviceUid) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || path.resolve(file) !== file || realpathSync(file) !== file) fail('path is not absolute and canonical');
  const pieces = file.split('/').filter(Boolean);
  let current = '/';
  for (const part of [null, ...pieces.slice(0, -1)]) {
    if (part) current = path.join(current, part);
    const stat = lstatSync(current);
    if (!stat.isDirectory() || ![0, serviceUid].includes(stat.uid) || (stat.mode & 0o022) !== 0) fail('unsafe directory owner or permissions');
    noAcl(current);
    localMount(current);
  }
  localMount(file);
  return lstatSync(file);
}

function localAccounts() {
  // These inputs and the ACL inspector must not be mutable by either participant.
  for (const file of ['/etc/nsswitch.conf', '/etc/passwd', '/etc/group', '/usr/bin/getfacl']) {
    const stat = checkedPath(file, 0);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) !== 0) fail('account or ACL verification input is not root-owned');
    noAcl(file);
  }
  const nss = readFileSync('/etc/nsswitch.conf', 'utf8');
  for (const kind of ['passwd', 'group']) {
    const entries = nss.split('\n').filter((line) => new RegExp(`^\\s*${kind}\\s*:`).test(line));
    if (entries.length !== 1 || entries[0].replace(/#.*/, '').split(':')[1].trim() !== 'files') fail('account resolution must use local files only');
  }
  const initgroups = nss.split('\n').filter((line) => /^\s*initgroups\s*:/.test(line));
  if (initgroups.length > 1 || (initgroups.length === 1 && initgroups[0].replace(/#.*/, '').split(':')[1].trim() !== 'files')) fail('supplementary group resolution must use local files only');
  const passwd = readFileSync('/etc/passwd', 'utf8').trim().split('\n').map((line) => line.split(':'));
  const groups = readFileSync('/etc/group', 'utf8').trim().split('\n').map((line) => line.split(':'));
  if (passwd.some((row) => row.length < 7 || !/^\d+$/.test(row[2]) || !/^\d+$/.test(row[3])) || groups.some((row) => row.length < 4 || !/^\d+$/.test(row[2]))) fail('invalid local account database');
  if (new Set(passwd.map((row) => row[0])).size !== passwd.length || new Set(groups.map((row) => row[0])).size !== groups.length) fail('account and group names must be unique');
  return { passwd, groups };
}

function verifyLiveGroup(p) {
  const procMount = readFileSync('/proc/self/mountinfo', 'utf8').split('\n').find((line) => {
    const [left, right] = line.split(' - ');
    return right?.startsWith('proc ') && left.split(' ')[4] === '/proc';
  });
  if (!procMount || /(?:^|[, ])hidepid=(?!0(?:[, ]|$))/.test(procMount)) fail('a fully visible proc filesystem is required');
  for (const pid of readdirSync('/proc').filter((entry) => /^\d+$/.test(entry))) {
    let status;
    try { status = readFileSync(`/proc/${pid}/status`, 'utf8'); }
    catch (error) { if (error.code === 'ENOENT' || error.code === 'ESRCH') continue; throw error; }
    const uids = status.match(/^Uid:\s*(.+)$/m)?.[1].trim().split(/\s+/).map(Number);
    const gids = status.match(/^Gid:\s*(.+)$/m)?.[1].trim().split(/\s+/).map(Number);
    const groups = status.match(/^Groups:[ \t]*([^\n]*)$/m)?.[1].trim().split(/\s+/).filter(Boolean).map(Number);
    if (!uids || !gids || !groups) fail('cannot inspect live process identities');
    if ([...gids, ...groups].includes(p.groupGid) && uids[1] !== 0 && uids.some((uid) => uid !== p.serviceUid && uid !== p.hostUid)) fail('instance group is held by another live identity');
  }
}

function profile(settings, role) {
  const p = settings?.deployment;
  if (!p || !['serviceUid', 'hostUid', 'groupGid'].every((key) => Number.isSafeInteger(p[key]) && p[key] > 0) || p.serviceUid === p.hostUid) fail('distinct non-root deployment identities are required');
  const { passwd, groups } = localAccounts();
  const service = passwd.filter((row) => Number(row[2]) === p.serviceUid);
  const host = passwd.filter((row) => Number(row[2]) === p.hostUid);
  const group = groups.filter((row) => Number(row[2]) === p.groupGid);
  if (service.length !== 1 || host.length !== 1 || group.length !== 1) fail('deployment accounts and group must be unique');
  const permitted = new Set([service[0][0], host[0][0]]);
  const members = group[0][3] ? group[0][3].split(',') : [];
  if (members.some((name) => !permitted.has(name)) || passwd.some((row) => Number(row[3]) === p.groupGid && !permitted.has(row[0]))) fail('instance group is not exclusive');
  if (!members.includes(host[0][0]) && Number(host[0][3]) !== p.groupGid) fail('host is not a member of its instance group');
  const uid = p[role === 'service' ? 'serviceUid' : 'hostUid'];
  if (process.geteuid() !== uid || process.getuid() !== uid) fail('incorrect process identity');
  const status = readFileSync('/proc/self/status', 'utf8');
  const userIds = status.match(/^Uid:\s*(.+)$/m)?.[1].trim().split(/\s+/).map(Number);
  const capabilities = ['CapEff', 'CapPrm', 'CapInh', 'CapAmb'].map((key) => status.match(new RegExp(`^${key}:\\s*([0-9a-f]+)$`, 'mi'))?.[1]);
  const uidMap = readFileSync('/proc/self/uid_map', 'utf8').trim().split(/\s+/).map(Number);
  if (!userIds || userIds.length !== 4 || userIds.some((id) => id !== uid) || capabilities.some((cap) => !cap || BigInt(`0x${cap}`) !== 0n) || uidMap.length !== 3 || uidMap[0] !== 0 || uidMap[1] !== 0 || uidMap[2] !== 4294967295) fail('saved identities, capabilities or user namespace are not supported');
  if (role === 'host' && !process.getgroups().includes(p.groupGid)) fail('host process lacks instance group');
  verifyLiveGroup(p);
  return p;
}

function lockFile(file, expected, p) {
  const stat = checkedPath(file, p.serviceUid);
  const dir = lstatSync(path.dirname(file));
  if (dir.uid !== p.serviceUid || dir.gid !== p.groupGid || (dir.mode & 0o7777) !== 0o710) fail('lock directory must be service-owned and mode 0710');
  if (!stat.isFile() || stat.nlink !== 1 || stat.uid !== p.serviceUid || stat.gid !== p.groupGid || (stat.mode & 0o7777) !== 0o660 || stat.size < 512) fail('lock must be an initialized SQLite file with safe owner, group and permissions');
  noAcl(file);
  if (!expected || expected.device !== String(stat.dev) || expected.inode !== String(stat.ino)) fail('lock identity changed');
  for (const suffix of ['-journal', '-wal', '-shm']) {
    try { lstatSync(file + suffix); fail('unexpected lock side file'); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
}

export function validateLockDeployment(settings, role) {
  try {
    if (process.platform !== 'linux') fail(`production coordination is not verified on ${process.platform}; Linux POSIX profile required`);
    const p = profile(settings, role);
    if (settings.processLock === settings.commitLock) fail('locks must be distinct');
    lockFile(settings.processLock, settings.expected?.process, p);
    lockFile(settings.commitLock, settings.expected?.commit, p);
    if (path.dirname(settings.processLock) !== path.dirname(settings.commitLock)) fail('instance locks must share one directory');
    return p;
  } catch (error) {
    if (error instanceof CoordinationError) throw error;
    fail(`deployment validation failed: ${error.code || error.message}`);
  }
}

export function validatePrivateInput(file, serviceUid) {
  try {
    const stat = checkedPath(file, serviceUid);
    const dir = lstatSync(path.dirname(file));
    if (dir.uid !== serviceUid || (dir.mode & 0o7777) !== 0o700 || !stat.isFile() || stat.nlink !== 1 || stat.uid !== serviceUid || (stat.mode & 0o7777) !== 0o600) fail('private input must be service-owned and inaccessible to hosts');
    noAcl(file);
  } catch (error) {
    if (error instanceof CoordinationError) throw error;
    fail(`private input validation failed: ${error.code || error.message}`);
  }
}

export function validateServiceDeployment(dbPath, coordination) {
  try {
    if (!coordination || typeof coordination !== 'object' || Array.isArray(coordination) || !Object.keys(coordination).length) fail('instance lock configuration missing');
    const profiles = Object.values(coordination).map((settings) => validateLockDeployment(settings, 'service'));
    const serviceUid = profiles[0].serviceUid;
    if (profiles.some((p) => p.serviceUid !== serviceUid) || new Set(profiles.map((p) => p.hostUid)).size !== profiles.length || new Set(profiles.map((p) => p.groupGid)).size !== profiles.length) fail('instances must have distinct host identities and groups');
    const stat = checkedPath(dbPath, serviceUid);
    const dir = lstatSync(path.dirname(dbPath));
    if (dir.uid !== serviceUid || (dir.mode & 0o7777) !== 0o700 || !stat.isFile() || stat.nlink !== 1 || stat.uid !== serviceUid || (stat.mode & 0o7777) !== 0o600) fail('business database and directory must be service-private');
    noAcl(dbPath);
    for (const suffix of ['-journal', '-wal', '-shm']) {
      try {
        const side = lstatSync(dbPath + suffix);
        if (!side.isFile() || side.nlink !== 1 || side.uid !== serviceUid || (side.mode & 0o077) !== 0) fail('unsafe business database side file');
        noAcl(dbPath + suffix);
      } catch (error) { if (error.code !== 'ENOENT') throw error; }
    }
    if ((process.umask() & 0o077) !== 0o077) fail('service umask must be 077');
    return serviceUid;
  } catch (error) {
    if (error instanceof CoordinationError) throw error;
    fail(`deployment validation failed: ${error.code || error.message}`);
  }
}
