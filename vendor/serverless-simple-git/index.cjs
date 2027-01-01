// The Serverless 3 dashboard plugin calls the CommonJS export at module load.
// simple-git 4 exposes the same factory as a named export.
module.exports = require('simple-git-v4').simpleGit;
