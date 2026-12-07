#!/usr/bin/env node
import { executeCliCommand } from '../src/cli.mjs';

executeCliCommand(process.argv.slice(2))
  .then((code) => {
    if (typeof code === 'number') process.exitCode = code;
  })
  .catch((err) => {
    console.error(`\x1b[31m錯誤:\x1b[0m ${err.message}`);
    process.exitCode = 1;
  });
