'use strict';
const fs = require('fs');
function readNdjson(file) {
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}
module.exports = { readNdjson };
