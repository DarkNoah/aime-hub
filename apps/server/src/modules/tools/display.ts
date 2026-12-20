import {
  defaultToolDisplay,
  displayFields,
  type ToolDisplayConfig,
} from '@app/plugin-sdk/tools';
import { normalizeToolId } from '@aime/shared/tools';

// These selectors are also used for persisted calls without constructing a tool.
const definitions = new Map<string, ToolDisplayConfig>(
  Object.entries({
    read_file: displayFields('read', 'path', 'file_path'),
    extract: displayFields('read', 'source'),
    transcriptions: displayFields('read', 'file'),
    web_search: displayFields('search', 'query'),
    web_fetch: displayFields('read', 'url'),
    knowledge_search: displayFields('search', 'query'),
    knowledge_list: displayFields('read'),
    knowledge_create: displayFields('write', 'name'),
    knowledge_get_document: displayFields('read', 'item_id'),
    knowledge_save_document: displayFields('write', 'title', 'name', 'item_id'),
    knowledge_archive_document: displayFields('write', 'item_id'),
    automation_get: displayFields('read', 'id'),
    automation_list: displayFields('read', 'scope'),
    automation_history: displayFields('read', 'id'),
    automation_save: displayFields('write', 'name', 'title', 'id'),
    automation_delete: displayFields('write', 'id'),
    automation_run: displayFields('execute', 'id'),
    curr_time: displayFields('read'),
    list_voices: displayFields('read'),
    sleep: displayFields('execute', 'label', 'durationMs'),
    exec: {
      category: 'execute',
      displayDescription: ({ code }) => {
        if (typeof code !== 'string') return '';
        const calls = code
          .slice(0, 4096)
          .matchAll(/\b(?:tools|browser)\.([a-zA-Z0-9_]+)\s*\(/g);
        return (
          [...new Set(Array.from(calls, (match) => match[1]))]
            .slice(0, 4)
            .join(', ') || 'JavaScript'
        );
      },
    },
    exec_command: displayFields('execute', 'label', 'cmd'),
    execute_command: displayFields('execute', 'command', 'cmd'),
    write_stdin: displayFields('execute', 'session_id'),
    issue: displayFields('write', 'command'),
    image_gen: displayFields('generate', 'prompt'),
    video_gen: displayFields('generate', 'prompt', 'reference_task_type'),
    speech: displayFields('generate', 'input', 'text'),
    ask_user: displayFields('interact', 'question'),
    request_authorization: displayFields('interact', 'mcpId', 'reason'),
    intelligent_ui: displayFields('interact', 'title'),
    submit_plan: displayFields('interact', 'title'),
    reply_weixin: displayFields('write', 'type'),
    task_write: displayFields('write', 'title', 'description'),
    task_update: displayFields('write', 'title', 'taskId', 'id'),
    task_complete: displayFields('write', 'taskId', 'id'),
    task_check: displayFields('read', 'taskId', 'id'),
    skill: displayFields('read', 'name', 'skillName'),
    skill_read: displayFields('read', 'path', 'name', 'skillName'),
  } satisfies Record<string, ToolDisplayConfig>),
);

export function toolDisplayConfig(name: string): ToolDisplayConfig {
  const id = normalizeToolId(name);
  const config = definitions.get(id);
  if (config) return config;
  if (id.startsWith('browser_'))
    return displayFields(
      /snapshot|screenshot|list|read|state/.test(id) ? 'read' : 'interact',
      'url',
      'title',
      'ref',
    );
  return defaultToolDisplay(id);
}

export function toolDisplay(
  name: string,
  input: unknown,
  config = toolDisplayConfig(name),
) {
  let description = '';
  try {
    const args: unknown = typeof input === 'string' ? JSON.parse(input) : input;
    if (args && typeof args === 'object' && !Array.isArray(args))
      description = config.displayDescription(args as Record<string, unknown>);
  } catch {
    // Incomplete streaming arguments and plugin formatters must not break a snapshot.
  }
  if (/^https?:\/\//i.test(description)) {
    try {
      const url = new URL(description);
      description = url.origin + url.pathname;
    } catch {
      description = '';
    }
  }
  const text =
    typeof description === 'string'
      ? description.slice(0, 241).replace(/\s+/g, ' ').trim()
      : '';
  return {
    category: config.category,
    displayDescription: /^data:/i.test(text)
      ? ''
      : text.length > 240
        ? text.slice(0, 239) + '…'
        : text,
  };
}
