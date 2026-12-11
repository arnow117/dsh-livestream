import { parentPort, workerData } from 'node:worker_threads';
import { validateLockDeployment } from './deployment-validation.mjs';

try {
  validateLockDeployment(workerData.settings, workerData.role);
  parentPort.postMessage({ ok: true });
} catch (error) {
  parentPort.postMessage({ ok: false, message: error.message });
}
