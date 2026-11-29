import { quickstart } from '../src/quickstart.mjs';

quickstart().then(result => { process.exitCode = result.code; })
  .catch(error => { console.error(error.message); process.exitCode = 2; });
