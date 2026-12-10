// Stub out ssh2's optional chacha20-poly1305 Emscripten WASM module in Cloudflare Workers,
// where runtime WebAssembly.instantiate() from base64 bytes is disallowed.
// Dedicated Rental v1 strictly negotiates AES-CTR/AES-GCM ciphers only.
module.exports = function createPoly1305Stub() {
  return Promise.resolve({
    HEAPU8: new Uint8Array(64),
    _malloc() {
      return 0;
    },
    cwrap() {
      return function disabledPoly1305() {
        throw new Error("chacha20-poly1305 is disabled in Cloudflare Workers");
      };
    },
  });
};
