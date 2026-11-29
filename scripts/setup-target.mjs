import { setupTarget } from '../src/setup-target.mjs';

setupTarget().catch(error => { console.error(error.message); process.exitCode = 2; });
