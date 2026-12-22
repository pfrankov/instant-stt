// URLs are relative to the deployment directory. The single-file build
// resolves the very same assets to embedded ArrayBuffers.
export function asset(name) {
  return new URL(name, import.meta.url).href;
}
