import { rpc, required } from '../../rpc/context.js';
import type { ToolService } from './service.js';

export function toolRouter(service?: ToolService) {
  const p = rpc.tools;
  return p.router({
    list: p.list.handler(() => required(service).list()),
    testDefinition: p.testDefinition.handler(({ input, context, signal }) =>
      required(service).testDefinition(
        input.params.toolId,
        context.userId,
        signal,
      ),
    ),
    runTest: p.runTest.handler(({ input, context, signal }) =>
      required(service).runTest(
        input.params.toolId,
        input.body.input,
        context.userId,
        signal,
      ),
    ),
    update: p.update.handler(({ input }) =>
      required(service).update(input.params.toolId, input.body),
    ),
    setEnabled: p.setEnabled.handler(({ input }) =>
      required(service).setEnabled(input.params.toolId, input.body.enabled),
    ),
  });
}
