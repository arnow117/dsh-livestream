import base from './registration.config';

// The configured policy can contain a private URL: no replay, trace or video.
export default { ...base, tests: 'registration-private.e2e.ts', trace: 'off' as const,
  video: 'off' as const, cache: 'off' as const,
  output: `${process.env.DSH_PUBLIC_CHAT_E2E_ROOT}/output/private-e2e` };
