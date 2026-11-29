import test from 'node:test';
import assert from 'node:assert/strict';
import { runProcess } from '../src/core.mjs';

test('Windows timeout stops the CLI child and its descendant', { skip: process.platform !== 'win32' }, async () => {
  const parent = `const {spawn}=require('node:child_process');
    const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});
    console.log(child.pid);setInterval(()=>{},1000);`;
  const result = await runProcess(process.execPath, ['-e', parent], { timeoutMs: 1500 });
  assert.equal(result.timedOut, true);
  const pid = Number(result.stdout.trim());
  assert.ok(Number.isInteger(pid) && pid > 0);
  await new Promise(resolveWait => setTimeout(resolveWait, 300));
  assert.throws(() => process.kill(pid, 0), /ESRCH|no such process/i);
});
