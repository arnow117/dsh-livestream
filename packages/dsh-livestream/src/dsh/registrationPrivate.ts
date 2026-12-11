/** The fixed SDK's Remote invocation carries the authenticated Peer. Exact fetch
 * callbacks do not, so private registration is never routed through them. */
import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { constants, closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);
type Binding = { enabled: true; profile: string; identity: string; base: string; table: string; row: string; fields: Array<{ id: string; label: string }> };
type Snapshot = { binding: Binding; fingerprint: string };
type Projection = Array<{ label: string; value: string }>;
type Reader = { capture(): Snapshot | null; read(snapshot: Snapshot, signal: AbortSignal): Promise<Projection | null>; current(snapshot: Snapshot, signal: AbortSignal): Promise<boolean> };
const isRecord = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value);
const id = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(value);

/** Default disabled. Any malformed, changed or non-private binding is rejected. */
export function registrationReader(dataDir: string, execute?: (args: string[], signal: AbortSignal) => Promise<unknown>): Reader {
  const file = join(dataDir, 'private-registration.json');
  const capture = (): Snapshot | null => {
    let fd: number;
    try { fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW); } catch { return null; }
    try {
      const stat = fstatSync(fd);
      if (!stat.isFile() || stat.uid !== process.getuid?.() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.size > 16384) return null;
      const bytes = readFileSync(fd);
      const after = fstatSync(fd);
      if (bytes.length !== stat.size || stat.ino !== after.ino || stat.size !== after.size || stat.mtimeMs !== after.mtimeMs) return null;
      const raw: unknown = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes));
      if (!isRecord(raw) || raw.enabled !== true || !id(raw.profile) || !id(raw.identity) || !id(raw.base) || !id(raw.table) || !id(raw.row)
        || !Array.isArray(raw.fields) || raw.fields.length < 1 || raw.fields.length > 20) return null;
      const fields: Binding['fields'] = [];
      for (const field of raw.fields) {
        if (!isRecord(field) || !id(field.id) || typeof field.label !== 'string' || !field.label.trim() || field.label.length > 80) return null;
        if (fields.some((item) => item.id === field.id || item.label === field.label)) return null;
        fields.push({ id: field.id, label: field.label });
      }
      return { binding: { enabled: true, profile: raw.profile, identity: raw.identity, base: raw.base, table: raw.table, row: raw.row, fields }, fingerprint: createHash('sha256').update(bytes).digest('hex') };
    } catch { return null; } finally { closeSync(fd); }
  };
  const command = async (args: string[], signal: AbortSignal): Promise<unknown> => {
    if (execute) return execute(args, signal);
    const { stdout } = await run('/opt/homebrew/bin/lark-cli', args, {
      shell: false, timeout: 15000, maxBuffer: 65536, signal,
      env: { ...process.env, LARKSUITE_CLI_NO_UPDATE_NOTIFIER: '1', LARKSUITE_CLI_NO_SKILLS_NOTIFIER: '1' },
    });
    return JSON.parse(stdout);
  };
  const current = async (snapshot: Snapshot, signal: AbortSignal): Promise<boolean> => {
    if (signal.aborted || capture()?.fingerprint !== snapshot.fingerprint) return false;
    try {
      const auth = await command(['--profile', snapshot.binding.profile, 'auth', 'status', '--verify', '--json'], signal);
      if (!isRecord(auth) || auth.identity !== 'user' || auth.verified !== true || !isRecord(auth.identities)) return false;
      const user = auth.identities.user;
      return !signal.aborted && capture()?.fingerprint === snapshot.fingerprint
        && isRecord(user) && user.openId === snapshot.binding.identity;
    } catch { return false; }
  };
  return {
    capture, current,
    async read(snapshot, signal) {
      if (!(await current(snapshot, signal))) return null;
      const { profile, base, table, row, fields } = snapshot.binding;
      try {
        const result = await command(['--profile', profile, 'base', '+record-get', '--as', 'user', '--base-token', base,
          '--table-id', table, '--record-id', row, ...fields.flatMap((field) => ['--field-id', field.id]), '--format', 'json'], signal);
        if (!isRecord(result) || result.ok !== true || result.identity !== 'user' || !isRecord(result.data)) return null;
        const { record_id_list: recordIds, field_id_list: fieldIds, data: rows } = result.data;
        if (!Array.isArray(recordIds) || recordIds.length !== 1 || recordIds[0] !== row
          || !Array.isArray(fieldIds) || !fieldIds.every(id) || new Set(fieldIds).size !== fieldIds.length
          || !Array.isArray(rows) || rows.length !== 1 || !Array.isArray(rows[0]) || rows[0].length !== fieldIds.length) return null;
        const values = rows[0];
        const projection: Projection = [];
        for (const field of fields) {
          const value = values[fieldIds.indexOf(field.id)];
          if (typeof value !== 'string' || value.length > 2000 || /https?:\/\/|\b(?:rec|tbl|fld)_[A-Za-z0-9]+/i.test(value)) return null;
          projection.push({ label: field.label, value });
        }
        return await current(snapshot, signal) ? projection : null;
      } catch { return null; }
    },
  };
}

/**
 * 私有登记在宿主进程里另起一套内存 SDK 根，用到的十项宿主 SDK。
 *
 * 说明符必须是字面量。正式安装是复制安装：宿主提供的包只有写进 package.json 的
 * peerDependencies，才会被安装器挂回安装件；拼接出来的说明符构建期的声明检查
 * 看不见，标准安装里就解析不到，登记入口因此不挂载（AC-06）。
 * `as string` 让 TypeScript 不去解析宿主包的类型：这些包的类型不参与插件的
 * 编译期契约，运行期由宿主提供。
 */
const sdk = {
  protocol: () => import('@deepseek-ai/dsh-typert-protocol' as string),
  cordis: () => import('@deepseek-ai/cordis' as string),
  llm: () => import('@deepseek-ai/dsh-llm' as string),
  sessions: () => import('@deepseek-ai/dsh-session' as string),
  projections: () => import('@deepseek-ai/dsh-session-projection' as string),
  prompt: () => import('@deepseek-ai/dsh-system-prompt' as string),
  tools: () => import('@deepseek-ai/dsh-tools' as string),
  executor: () => import('@deepseek-ai/dsh-tool-executor-native' as string),
  agents: () => import('@deepseek-ai/dsh-agent' as string),
  loop: () => import('@deepseek-ai/dsh-agent-loop' as string),
};

/** Installs only a Gateway Remote; each call owns an isolated in-memory SDK root. */
export async function installPrivateRegistration(ctx: any, reader: Reader): Promise<() => void> {
  const [protocol, cordis, llm, sessions, projections, prompt, tools, executor, agents, loop] = await Promise.all([
    sdk.protocol(), sdk.cordis(), sdk.llm(), sdk.sessions(), sdk.projections(),
    sdk.prompt(), sdk.tools(), sdk.executor(), sdk.agents(), sdk.loop(),
  ]);
  let initializer: (this: any) => void;
  class PrivateRegistration extends protocol.TypertRemoteService {
    constructor(scope: any) { super(scope, 'private-registration'); initializer.call(this); }
    async turn() {
      const invocation = this.ctx.invocation;
      const peer = invocation?.peer;
      const snapshot = reader.capture();
      if (!snapshot) return { status: 'disabled' };
      if (peer?.principal?.kind !== 'owner' || !peer.signal || !invocation.signal) return { status: 'denied' };
      const signal = AbortSignal.any([peer.signal, invocation.signal, AbortSignal.timeout(45000)]);
      const current = () => !signal.aborted && reader.capture()?.fingerprint === snapshot.fingerprint;
      if (!current() || !(await reader.current(snapshot, signal))) return { status: 'denied' };
      const root = new cordis.Context();
      let handle: any; let messageId = ''; let claimed = false; let result: Projection | null = null; let round = 0;
      class PrivateModel extends llm.LlmAdapter {
        async *stream(options: any) {
          options.signal?.throwIfAborted(); round++;
          const block = round === 1 ? { type: 'tool-call', id: randomUUID(), name: 'get_private_registration', arguments: '{}' }
            : { type: 'text', text: '登记查询已处理。' };
          yield { type: 'block-start', index: 0, blockType: block.type };
          yield { type: 'block-end', index: 0, block };
          yield { type: 'usage', usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 } };
          yield { type: 'finish', reason: { kind: round === 1 ? 'tool-calls' : 'stop' } };
        }
      }
      try {
        await root.plugin(llm.default); root.llm.registerAdapter(['private-local'], new PrivateModel());
        await root.plugin(sessions.default); await root.plugin(projections.default); await root.plugin(prompt.default, { personaPrefix: '' });
        await root.plugin(tools.default);
        await root.plugin({ inject: ['tools'], apply(scope: any) { scope.tools.setExecutor(new executor.NativeToolExecutor(scope, () => 1)); } });
        await root.plugin(agents.default); await root.plugin(loop.default, { agents: [] });
        root.on('agent/pre-step', async ({ agent, messages }: any, next: () => Promise<unknown>) => {
          if (agent === handle?.agent && messages.some((entry: any) => entry.id === messageId)) claimed = true;
          return next();
        });
        handle = await root.agents.create({ sessionId: sessions.SessionId('dsh-private-registration-' + randomUUID()), agentOptions: { provider: 'private-local', model: 'status', maxTokens: 100 },
          setup(scope: any, agent: any) {
            scope.tools.register(tools.defineTool({ name: 'get_private_registration', description: '读取宿主固定绑定的登记投影；只返回操作状态。', parameters: {},
              output: { schema: { type: 'string' }, render: (_args: unknown, value: string) => [{ type: 'text', text: value }] },
              async execute(args: unknown, execution: any) {
                if (!isRecord(args) || Object.keys(args).length || execution.agent !== agent || !claimed || !current() || execution.signal.aborted) return 'denied';
                result = await reader.read(snapshot, AbortSignal.any([signal, execution.signal]));
                return current() && !execution.signal.aborted && result ? 'ready' : 'denied';
              },
            }), { when: ({ agent: target }: any) => target === agent && current() });
          },
        });
        const message = llm.createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: '读取已绑定的登记状态。' }] });
        messageId = message.id; handle.agent.followup(message);
        const abort = () => handle.agent.cancel?.({ kind: 'user' }, { keepInbox: false });
        signal.addEventListener('abort', abort, { once: true });
        try { await handle.agent.whenIdle(); } finally { signal.removeEventListener('abort', abort); }
        const events = handle.agent.session.snapshotEvents(0);
        const completed = events.filter((event: any) => event.type === 'turn/end').at(-1)?.data?.reason?.kind === 'completed';
        if (!completed || !current() || !result || !(await reader.current(snapshot, signal)) || !current()) return { status: 'denied' };
        return { status: 'ready', projection: result };
      } catch { return { status: 'denied' }; }
      finally { try { await handle?.dispose(); } finally { await root.fiber.dispose(); } }
    }
  }
  protocol.Remote(PrivateRegistration.prototype.turn, { kind: 'method', name: 'turn', static: false, private: false,
    addInitializer(fn: (this: any) => void) { initializer = fn; } });
  const fiber = await ctx.plugin(PrivateRegistration);
  return () => { void fiber?.dispose?.(); };
}
