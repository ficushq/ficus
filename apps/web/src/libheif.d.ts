/**
 * libheif's WebAssembly build with the binary embedded, as an ES module. lib/chatImages/heic.ts loads it
 * on demand and describes the small part of its API it uses.
 */
declare module 'libheif-js/libheif-wasm/libheif-bundle.mjs' {
  const libheif: () => unknown
  export default libheif
}
