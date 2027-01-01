'use strict';

const { CronExpressionParser } = require('cron-parser-v5');

exports.parseExpression = (expression, options) =>
  CronExpressionParser.parse(expression, options);
