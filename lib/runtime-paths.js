'use strict';

const path = require('node:path');

function dataRoot() {
  if (process.env.NOVEL_HANDOFF_DATA_DIR) {
    return path.resolve(process.env.NOVEL_HANDOFF_DATA_DIR);
  }
  return path.resolve(__dirname, '..', 'data');
}

function fanqieProfileDir() {
  return path.join(dataRoot(), 'fanqie-profile');
}

module.exports = { dataRoot, fanqieProfileDir };
