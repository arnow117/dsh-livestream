/** These checks do not authenticate the source of either observation. */
type Observation = {
  observedAt: string;
  harnessRoot: string;
  installationRoot: string;
  installationId: string;
  voiceDataRoot: string;
  groupDigest: string;
  installationLock: { dev: string; ino: string };
  system: { bootSessionUuid: string; bootTime: { sec: number; usec: number }; machineInstallationDigest: string };
};
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const sha = /^[0-9a-f]{64}$/;
function time(value: string): number {
  const result = Date.parse(value);
  if (!Number.isSafeInteger(result) || new Date(result).toISOString() !== value) throw new Error('invalid observation time');
  return result;
}
function boot(value: Observation['system']['bootTime']): number {
  if (!value || !Number.isSafeInteger(value.sec) || value.sec <= 0 || !Number.isInteger(value.usec) || value.usec < 0 || value.usec >= 1_000_000 || !Number.isSafeInteger(value.sec * 1000)) throw new Error('invalid boot time');
  return value.sec * 1000 + value.usec / 1000;
}
export function verifyRebootObservations(previous: Observation, current: Observation, groupStartedAt: number[]): void {
  if (!previous || !current || !previous.system || !current.system || !previous.installationLock || !current.installationLock) throw new Error('missing observation');
  for (const o of [previous, current]) {
    if (!uuid.test(o.system.bootSessionUuid) || !sha.test(o.system.machineInstallationDigest) || !sha.test(o.installationId) || !sha.test(o.groupDigest)
      || !o.harnessRoot?.startsWith('/') || !o.installationRoot?.startsWith('/') || !o.voiceDataRoot?.startsWith('/')
      || !/^\d+$/.test(o.installationLock.dev) || !/^\d+$/.test(o.installationLock.ino)) throw new Error('invalid observation identity');
  }
  if (previous.system.bootSessionUuid.toUpperCase() === current.system.bootSessionUuid.toUpperCase()) throw new Error('same boot session');
  for (const key of ['harnessRoot', 'installationRoot', 'installationId', 'voiceDataRoot', 'groupDigest'] as const) {
    if (previous[key] !== current[key]) throw new Error('observation identity mismatch');
  }
  if (previous.system.machineInstallationDigest !== current.system.machineInstallationDigest
    || previous.installationLock.dev !== current.installationLock.dev || previous.installationLock.ino !== current.installationLock.ino) throw new Error('machine or lock identity mismatch');
  const oldObserved = time(previous.observedAt); const newObserved = time(current.observedAt);
  const oldBoot = boot(previous.system.bootTime); const newBoot = boot(current.system.bootTime);
  if (!groupStartedAt.length || groupStartedAt.some(n => !Number.isSafeInteger(n) || n <= 0 || n > oldObserved)
    || oldBoot > oldObserved || newBoot <= oldObserved || newBoot > newObserved || newObserved <= oldObserved
    || groupStartedAt.some(n => newBoot <= n)) throw new Error('observation time contradiction');
}
