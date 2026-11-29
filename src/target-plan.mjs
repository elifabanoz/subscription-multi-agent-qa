import { readdir } from 'node:fs/promises';
import { join, relative } from 'node:path';
import { availableParallelism } from 'node:os';
import { validateConfig } from './core.mjs';

const ignored = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.expo', 'coverage',
  'vendor', '.venv', 'venv', 'target', 'runs']);

// A bounded, read-only filename scan. It never runs target code or reads source contents.
export async function inspectProjectPaths(root, { maxFiles = 5000, maxDepth = 7 } = {}) {
  const paths = [];
  async function visit(directory, depth) {
    if (depth > maxDepth || paths.length >= maxFiles) return;
    let entries;
    try { entries = await readdir(directory, { withFileTypes: true }); }
    catch { return; }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (paths.length >= maxFiles) break;
      if (entry.isSymbolicLink()) continue;
      const full = join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!ignored.has(entry.name)) await visit(full, depth + 1);
      } else if (entry.isFile()) paths.push(relative(root, full).replaceAll('\\', '/').toLowerCase());
    }
  }
  await visit(root, 0);
  return paths;
}

export function proposeTargetPlan(base, target, paths, { parallel, providerParallel, hostParallelism = availableParallelism() } = {}) {
  const config = structuredClone(base);
  const has = pattern => paths.some(path => pattern.test(path));
  const web = Boolean(target.web) || has(/(?:^|\/)(?:src|app|pages|components)\/.*\.(?:jsx?|tsx?|vue|svelte)$/);
  const android = Boolean(target.apkPath) || has(/(?:^|\/)android\/|(?:^|\/)app\/src\/main\/.*\.(?:kt|java)$/);
  const api = has(/(?:^|\/)(?:api|server|backend|controllers?|routes?)\/|(?:^|\/)src\/main\/java\/|(?:^|\/)manage\.py$/);
  const auth = api || has(/(?:^|\/)(?:auth|authentication|sessions?|login|permissions?)\b/);
  const data = api || has(/(?:^|\/)(?:prisma|migrations?|database|models?|entities)\/|(?:^|\/)(?:schema\.prisma|.*\.sql)$/);
  const ci = has(/^\.github\/workflows\/|(?:^|\/)(?:dockerfile|compose\.ya?ml|eas\.json)$/);
  const selected = [];
  const add = (id, role, focus, provider) => selected.push({ id, role, provider,
    dependsOn: id === 'inventory' ? [] : ['inventory'], focus });
  const templates = new Map(base.tasks.map(task => [task.id, task]));
  selected.push({ ...templates.get('inventory'), role: 'Project discovery' });
  if (auth) selected.push({ ...templates.get('identity-access'), role: 'Identity and access' });
  if (api) selected.push({ ...templates.get('backend-api'), role: 'Backend and API' });
  if (web || android) selected.push({ ...templates.get('frontend-client'), role: 'Web and mobile client' });
  if (data) selected.push({ ...templates.get('data-privacy'), role: 'Data and privacy' });
  if (web || android) add('accessibility', 'Accessibility',
    'Inspect keyboard, labels, focus, readable errors and small-screen usability on enabled clients. Separate source observations from live results.', 'codex');
  if (ci) add('delivery', 'Build and delivery',
    'Inspect build and CI configuration, release assumptions and reproducibility. Do not publish or run untrusted deployment commands.', 'claude');
  if (!api && !web && !android) add('source-quality', 'Source quality',
    'Inspect the project entry points, tests, error handling and likely regressions using source evidence. Do not infer runtime success.', 'claude');
  const specialists = selected.filter(task => task.id !== 'inventory').map(task => task.id);
  selected.push({ ...templates.get('cross-review'), role: 'Cross-review', dependsOn: specialists });
  config.tasks = selected;
  const suggestedProviderParallel = specialists.length >= 4 ? 2 : 1;
  config.maxParallel = parallel ?? Math.max(1, Math.min(4, hostParallelism, specialists.length,
    (providerParallel ?? suggestedProviderParallel) * 2));
  config.perProviderParallel = providerParallel ?? Math.min(suggestedProviderParallel, config.maxParallel);
  config.team.maxTurns = Math.max(base.team.maxTurns, Math.min(100, selected.length * 4));
  config.team.maxMessages = Math.max(base.team.maxMessages, Math.min(500, selected.length * 15));
  return validateConfig(config);
}
