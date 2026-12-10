#!/usr/bin/env node
import { runCli } from './app.mjs';

const controller = new AbortController();
process.once('SIGINT', () => controller.abort());
process.once('SIGTERM', () => controller.abort());
process.exitCode = await runCli(process.argv.slice(2), { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(660000)]) });
