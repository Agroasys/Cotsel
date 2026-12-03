'use strict';

const { deploymentProfile } = require('./deploymentProfile');
const cors = require('./cors');
const rateLimit = require('./rateLimit');
const readiness = require('./readiness');
const serviceVersion = require('./serviceVersion');

module.exports = {
  deploymentProfile,
  ...cors,
  ...rateLimit,
  ...readiness,
  ...serviceVersion,
};
