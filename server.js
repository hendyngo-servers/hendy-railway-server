'use strict';

const { startRelay } = require('./relay/server');

startRelay().catch((error) => {
  process.stderr.write(`[HENDY RELAY] ${error.message}\n`);
  process.exit(1);
});
