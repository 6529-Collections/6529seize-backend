// @serverless/utils uses the old CommonJS name in its download helper.
exports.fromBuffer = async function fromBuffer(buffer) {
  const { fileTypeFromBuffer } = await import('file-type-esm');
  return fileTypeFromBuffer(buffer);
};
