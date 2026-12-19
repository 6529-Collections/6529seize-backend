const { globSync } = require('glob');

function resolveEndpoints(patterns) {
  // Expand wildcards here. Swagger Autogen's internal glob callback was
  // removed in modern glob, but it accepts ordinary filenames directly.
  const files = globSync(patterns, {
    cwd: __dirname,
    dotRelative: true,
    nodir: true,
    posix: true
  });
  if (!files.length) throw new Error('No Swagger endpoint files matched');
  return files;
}

if (require.main === module) {
  const swaggerAutogen = require('swagger-autogen')();
  swaggerAutogen('./swagger_output.json', resolveEndpoints(['./app.ts']));
}

module.exports = { resolveEndpoints };
