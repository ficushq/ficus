# Third-party notices

Ficus's source license does not replace the licenses of its dependencies. Package distributions retain their own license files.

The browser voice denoiser includes a compiled dependency (DataDog/dtln-rs with TensorFlow Lite, built to WebAssembly). It is built from pinned sources by `apps/web/scripts/dtln/`; its [provenance, component inventory and license texts](apps/web/public/voice/dtln/README.md) are shipped alongside the asset, and `provenance.json` there is verified against the shipped file by a test. The TensorFlow Lite libraries inside it are the prebuilt archive upstream committed; their own build is not reproduced here.

The web chat composer decodes HEIC/HEIF photos with [`libheif-js`](https://github.com/catdad-experiments/libheif-js) (version 1.23.x, see `bun.lock`), an Emscripten build of [libheif](https://github.com/strukturag/libheif) compiled to WebAssembly and licensed under the [GNU Lesser General Public License v3.0](https://www.gnu.org/licenses/lgpl-3.0.html) (LGPL-3.0). Its source is at those links, and the npm package keeps the license texts (`libheif-wasm/LICENSE`). It is an unmodified dependency, and the web build emits it as its own lazily loaded chunk (`assets/libheif-bundle-*.js`), separate from the application code that calls it, so it can be replaced on its own.

Generated server, CLI, mobile and browser artifacts need a distribution-specific notice inventory before publication. The installed dependency manifest audit is supporting evidence, not that inventory: it includes development dependencies, examples and host-specific optional packages that may not ship.

The BigBrain integration mark (`apps/web/src/assets/bigbrain-app-icon.svg`) is the
unmodified BigBrain desktop app icon from `elsehow/bigbrain` at revision
`cb61ea00bf9b85cb4cea1c8717cedfb0a40896ed`, whose root license and package
metadata declare AGPL-3.0-only. Its [asset provenance](apps/web/src/assets/README.md)
records the upstream path and checksum. BigBrain branding is used to identify
the integration, without implying endorsement.
