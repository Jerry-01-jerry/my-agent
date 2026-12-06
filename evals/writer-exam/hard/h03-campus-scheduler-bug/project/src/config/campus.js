'use strict';
const CAMPUSES = { main: '本部', north: '北区', south: '南区' };
module.exports = { CAMPUSES, getCampusName: (k) => CAMPUSES[k] || k };
