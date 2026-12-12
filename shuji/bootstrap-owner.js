#!/usr/bin/env node
'use strict';

// Offline only. Redirect stdout to a private file, never to shared logs.
const path = require('node:path');
const { createAccounts } = require('./src/accounts');

if (process.argv.length !== 3) {
  console.error('Usage: node shuji/bootstrap-owner.js USERNAME');
  process.exitCode = 1;
} else {
  process.umask(0o077);
  const dataDir = process.env.SHUJI_DATA_DIR || path.join(__dirname, 'data');
  const accounts = createAccounts({ dataDir });
  try {
    const activation = accounts.bootstrapOwner(process.argv[2]);
    process.stdout.write(activation.token + '\n');
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  } finally {
    accounts.close();
  }
}
