import { expect, it } from 'vitest';

it('does not serve legacy course assets, bridge or reports from the stage', async () => {
  const { StageServer } = await import('../src/body/server');
  const { Stage } = await import('../src/body/stage');
  const server = new StageServer({
    port: 0,
    token: 'fixture',
    packageDir: process.cwd(),
    packs: {} as never,
    stage: new Stage(),
    current: () => ({ character: '', template: '' }),
  });
  try {
    await server.start();
    const base = new URL(server.url);
    expect(Number(base.port)).toBeGreaterThan(0);
    expect([3080, 3081, 7390, 8757]).not.toContain(Number(base.port));
    for (const [path, method] of [
      ['/course/asset/AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/index.html', 'GET'],
      ['/course/bridge', 'GET'],
      ['/course/report', 'POST'],
    ]) {
      const url = new URL(path, base);
      url.searchParams.set('token', 'fixture');
      const response = await fetch(url, { method });
      expect([404, 405]).toContain(response.status);
      expect(await response.text()).toBe('');
    }
  } finally {
    server.stop();
  }
});
