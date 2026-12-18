// The Serverless 3 CLI and its downloader expect a callable CommonJS export.
// Their extraction calls already await the result.
module.exports = async function decompress(...args) {
  const { default: extract } = await import('@xhmikosr/decompress');
  return extract(...args);
};
