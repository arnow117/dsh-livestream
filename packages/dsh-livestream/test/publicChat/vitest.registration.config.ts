import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
/** FEAT-016 专属 runner：只精确收集登记新增/受影响用例；输出与 cache 均落任务自有目录。 */
const ownedRoot = process.env.DSH_REGISTRATION_TEST_ROOT;

export default defineConfig({
  root,
  cacheDir: process.env.DSH_PUBLIC_CHAT_VITEST_CACHE ?? join(tmpdir(), 'dsh-registration-vitest-cache'),
  test: {
    include: ['test/publicChat/registration*.case.{ts,tsx}'],
    reporters: ['default'],
    coverage: {
      provider: 'v8',
      reportsDirectory: ownedRoot ? join(ownedRoot, 'coverage') : join(tmpdir(), 'dsh-registration-coverage'),
      include: [
        'src/publicChat/registrationPolicy.ts',
        'src/publicChat/registrationReplies.ts',
        'src/publicChat/settings.ts',
        'src/publicChat/PublicChatSettingsPanel.tsx',
        'src/publicChat/publicChatHost.ts',
        'src/publicChat/trustedSender.ts',
        'src/publicChat/ownerActions.ts',
        'src/publicChat/controller.ts',
        'src/publicChat/frozenController.ts',
        'src/publicChat/frozenGrant.ts',
        'src/publicChat/frozenJournal.ts',
        'src/publicChat/frozenControl.ts',
        'src/publicChat/frozenControlEvidence.ts',
        'src/publicChat/frozenSenderRuntime.ts',
        'src/publicChat/senderService.ts',
        'src/publicChat/senderClient.ts',
        'src/publicChat/helperLauncher.ts',
        'src/publicChat/rawProof.ts',
        'src/publicChat/inputBinding.ts',
        'src/publicChat/eventRef.ts',
        'src/publicChat/protocol.ts',
        'src/dsh/index.ts',
        'src/console/console.tsx',
      ],
    },
  },
});
