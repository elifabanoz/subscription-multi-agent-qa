import { isAbsolute, relative, resolve, sep } from 'node:path';

function safeRelative(root, file) {
  if (typeof file !== 'string' || file.length > 1024 || file.includes('\0')) return null;
  const path = relative(root, resolve(root, file));
  if (!path || path === '..' || path.startsWith('..' + sep) || isAbsolute(path)) return null;
  return path.split(sep).join('/');
}

function codexReadCommand(command) {
  if (typeof command !== 'string' || command.length > 512 || /[;&|`$\n\r]/.test(command)) return null;
  const wrapped = command.match(/^\/bin\/bash -lc '([^']+)'$/);
  const direct = wrapped ? wrapped[1] : command;
  const match = direct.match(/^\s*(?:cat\s+|sed\s+-n\s+['"]?\d+(?:,\d+)?p['"]?\s+)(['"]?)([\w./-]+)\1\s*$/);
  return match?.[2] ?? null;
}

export function sourceReadEvents(provider, line, root) {
  if (typeof line !== 'string' || line.length > 200000) return [];
  let event;
  try { event = JSON.parse(line); } catch { return []; }
  if (provider === 'claude' && event.type === 'assistant') {
    return (Array.isArray(event.message?.content) ? event.message.content : [])
      .filter(block => block?.type === 'tool_use' && block.name === 'Read')
      .map(block => ({ path: safeRelative(root, block.input?.file_path), id: block.id, phase: 'requested' }))
      .filter(item => item.path);
  }
  if (provider === 'codex' && event.type === 'item.completed' &&
      event.item?.type === 'command_execution' && event.item.exit_code === 0) {
    const path = safeRelative(root, codexReadCommand(event.item.command));
    return path ? [{ path, id: event.item.id, phase: 'read' }] : [];
  }
  return [];
}

export function sourceReadResults(provider, line) {
  if (provider !== 'claude' || typeof line !== 'string' || line.length > 200000) return [];
  let event;
  try { event = JSON.parse(line); } catch { return []; }
  if (event.type !== 'user') return [];
  return (Array.isArray(event.message?.content) ? event.message.content : [])
    .filter(block => block?.type === 'tool_result' && typeof block.tool_use_id === 'string')
    .map(block => ({ id: block.tool_use_id, success: block.is_error !== true }));
}
