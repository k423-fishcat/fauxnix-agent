import { parseCommand } from './parser.js';
import { EXECUTE_TRANSLATION, PURE_TRANSLATION, translateCommandList, wrapScript } from './translator.js';
import { planPreview, rgHeadBody } from './mcp-preview.js';
import { resolvePowerShell } from './powershell.js';
import './commands/install-all.js';
export { FauxnixSession } from './executor.js';
export { registeredNames } from './registry.js';
export { translatePipelineBody } from './translator.js';

// Bump for incompatible checkpoints or calls. Additive features such as
// session.exec are probed by the transport that requires them.
export const engineApi = 1;

const previews = process.platform === 'win32' && process.env.FAUXNIX_MCP_PREVIEW !== '0' && !resolvePowerShell().error;

export function compileCommand(command: string, mode = EXECUTE_TRANSLATION) {
  const list = parseCommand(command);
  const plans = translateCommandList(list, mode);
  if (previews) {
    list.segments.forEach(({ pipeline, background }, i) => {
      if (!background && pipeline.commands.length === 1) {
        const preview = planPreview(pipeline.commands[0]);
        if (preview) plans[i].preview = preview;
      } else if (!background && pipeline.commands.length === 2 && !plans[i].bodyForCwd) {
        plans[i].body = rgHeadBody(pipeline.commands, plans[i].body);
      }
    });
  }
  return plans;
}

export interface BatchStepInput {
  id?: string;
  command: string;
}

export class BatchCompileError extends Error {
  constructor(
    readonly stepIndex: number,
    readonly stepId: string | undefined,
    cause: unknown,
  ) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      'fauxnix: batch compile failed at step ' +
        String(stepIndex + 1) +
        (stepId ? ' (' + stepId + ')' : '') +
        ': ' +
        detail,
    );
    this.name = 'BatchCompileError';
  }
}

export function compileBatchSteps(steps: BatchStepInput[]) {
  return steps.map((step, index) => {
    try {
      return compileCommand(step.command, PURE_TRANSLATION);
    } catch (e) {
      throw new BatchCompileError(index, step.id, e);
    }
  });
}

export function translateToolResult(command: string) {
  try {
    const list = parseCommand(command);
    const plans = translateCommandList(list, PURE_TRANSLATION);
    const script = wrapScript(plans.map((p) => p.script).join('\n# ---- next segment ----\n'));
    return { content: [{ type: 'text' as const, text: script }] };
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    return { content: [{ type: 'text' as const, text: msg }], isError: true as const };
  }
}
