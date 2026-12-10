// Expo SDK 54 expects tar's former writable-stream API. Keep patched tar 8
// and adapt only that legacy call, waiting for extraction before finalizing.
const Module = require("node:module");
const { Duplex } = require("node:stream");
const original = Module._load;
Module._load = function (request, parent, ...rest) {
  const result = original.call(this, request, parent, ...rest);
  if (request !== "tar" || !parent?.filename.includes("@expo")) return result;
  const extract = (options, files) =>
    options.file || options.input
      ? result.extract(options, files)
      : Duplex.from(async (input) => {
          await result.extract({ ...options, input }, files);
        });
  return { ...result, extract, x: extract };
};
