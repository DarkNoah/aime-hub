import type { ToolCategory } from '@aime/shared/chat-turns';

export type ToolDisplayConfig = {
  category: ToolCategory;
  /** Return a short, public label. Never serialize the whole argument object. */
  displayDescription: (input: Readonly<Record<string, unknown>>) => string;
};

export function displayFields(
  category: ToolCategory,
  ...fields: string[]
): ToolDisplayConfig {
  return {
    category,
    displayDescription(input) {
      for (const key of fields) {
        const value = input[key];
        if (typeof value === 'number') return String(value);
        if (
          typeof value === 'string' &&
          value.trim() &&
          !/^\s*data:/i.test(value)
        )
          return value;
      }
      return '';
    },
  };
}

/** Dynamic tools (including MCP and plugin tools) need a policy even after unloading. */
export function defaultToolDisplay(name: string): ToolDisplayConfig {
  if (name.startsWith('agent-'))
    return displayFields('delegate', 'title', 'label');
  const action = name.startsWith('mcp__') ? name.split('__').at(-1)! : name;
  const words = action.toLowerCase().split(/[^a-z0-9]+/);
  const has = (...actions: string[]) =>
    actions.some((action) => words.includes(action));
  if (has('search', 'grep', 'find', 'glob', 'query'))
    return displayFields(
      'search',
      'query',
      'pattern',
      'keyword',
      'symbol',
      'path',
    );
  if (
    has(
      'write',
      'edit',
      'save',
      'create',
      'update',
      'delete',
      'remove',
      'publish',
      'move',
      'mkdir',
      'copy',
      'patch',
      'send',
      'order',
      'cancel',
      'stop',
    )
  )
    return displayFields(
      'write',
      'path',
      'file_path',
      'name',
      'title',
      'symbol',
      'id',
      'strategyId',
      'backtestId',
    );
  if (has('run', 'execute', 'start', 'analyze'))
    return displayFields('execute', 'name', 'title', 'strategyId', 'symbol');
  if (has('image', 'generate'))
    return displayFields('generate', 'symbol', 'prompt', 'name');
  if (
    has(
      'get',
      'read',
      'view',
      'list',
      'inspect',
      'fetch',
      'result',
      'status',
      'history',
      'guide',
      'versions',
      'compare',
      'positions',
      'bars',
      'indicators',
    )
  )
    return displayFields(
      'read',
      'path',
      'file_path',
      'symbol',
      'name',
      'id',
      'strategyId',
      'backtestId',
    );
  return displayFields('other', 'label', 'title');
}
