/**
 * FEAT-023 公开示例：文本变换工具。
 *
 * 这是一个可以公开再分发的最小工具示例：只做本地文本变换，不访问网络、不读写用户数据、
 * 不改变任何设置。它演示扩展一份工具时需要的全部接线——`defineTool` 声明参数与输出、
 * 由插件在固定作用域注册、用 `when` 做当轮准入，并在 `execute` 里再算一次准入，
 * 让「关闭 / 未授权 / 同名替换 / 撤权」都表现为原工具不执行。
 */
import { defineTool, type ToolDefinition } from '@deepseek-ai/dsh-tools';

/** 工具名。注册到工具注册表时使用这个名字。 */
export const EXAMPLE_TEXT_TOOL_NAME = 'example_text_transform';

/** 支持的变换样式。 */
export const EXAMPLE_TEXT_MODES = ['quote', 'upper', 'lower', 'reverse'] as const;

export type ExampleTextMode = (typeof EXAMPLE_TEXT_MODES)[number];

/** 当轮准入不通过时原工具给出的统一回答。 */
export const EXAMPLE_TEXT_REFUSAL = '当前回合不能使用示例文本变换工具。';

/** 参数不合法时的回答。 */
export const EXAMPLE_TEXT_INVALID = '示例文本变换参数无效：mode 只能是 quote、upper、lower 或 reverse。';

/**
 * 纯文本变换：确定性、无副作用，同样输入永远得到同样输出。
 * @param text - 待变换的原文
 * @param mode - 变换样式
 * @returns 变换后的文本
 */
export function transformExampleText(text: string, mode: ExampleTextMode): string {
  switch (mode) {
    case 'quote': return `「${text}」`;
    case 'upper': return text.toUpperCase();
    case 'lower': return text.toLowerCase();
    case 'reverse': return [...text].reverse().join('');
  }
}

/** 当回合准入判定：由插件提供，示例本身不关心具体规则。第二个参数是本工具自己的 definition。 */
export type ExampleTextAdmit = (exec: { agent?: unknown; signal?: AbortSignal }, definition: ToolDefinition) => boolean;

export interface ExampleTextTransformOptions {
  /**
   * 当回合准入判定。`when` 与 `execute` 共用同一份判定：
   * 判定不通过时工具不进入本轮工具清单，直接调用原工具也不会产生变换结果。
   */
  admit?: ExampleTextAdmit;
}

/**
 * 构造示例工具定义。
 * @param options - 当回合准入判定
 * @returns 可注册到工具注册表的工具定义
 */
export function createExampleTextTransformTool(options: ExampleTextTransformOptions = {}) {
  const stringOut = {
    schema: { type: 'string' as const },
    render: (_args: unknown, value: string) => [{ type: 'text' as const, text: value }],
  };
  const definition = defineTool({
    name: EXAMPLE_TEXT_TOOL_NAME,
    description: '把一句话按指定样式变换后原样返回：quote 用「」包住（默认），upper 转成大写，lower 转成小写，reverse 逐字倒序。'
      + '这是公开示例工具，只在本地做文本变换，不访问网络、不改变任何设置。',
    parameters: {
      text: { type: 'string', required: true, description: '要变换的原文' },
      mode: { type: 'string', description: '变换样式：quote（默认）、upper、lower、reverse' },
    },
    output: stringOut,
    async execute(args: unknown, exec: { agent?: unknown; signal?: AbortSignal }) {
      if (options.admit && !options.admit(exec, definition)) return EXAMPLE_TEXT_REFUSAL;
      const input = (args ?? {}) as { text?: unknown; mode?: unknown };
      const text = typeof input.text === 'string' ? input.text : '';
      const mode = input.mode === undefined ? 'quote' : input.mode;
      if (typeof mode !== 'string' || !EXAMPLE_TEXT_MODES.includes(mode as ExampleTextMode)) return EXAMPLE_TEXT_INVALID;
      return transformExampleText(text, mode as ExampleTextMode);
    },
  });
  return definition;
}
