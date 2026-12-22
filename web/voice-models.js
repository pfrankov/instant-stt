// Public, immutable checkpoints. Each has its own cache slot, so enabling
// speaker labels never evicts any of the four recent transcription languages.
export const voiceModels = Object.freeze([
  Object.freeze({
    name: 'segmentation',
    url: 'https://huggingface.co/onnx-community/pyannote-segmentation-3.0/resolve/733a93b6473d019a773298e08cefa686894b1854/onnx/model.onnx',
    size: 5986908,
    sha256: '057ee564753071c0b09b5b611648b50ac188d50846bff5f01e9f7bbf1591ea25'
  }),
  Object.freeze({
    name: 'embedding',
    url: 'https://huggingface.co/notaneimu/titanet-s-optimized-onnx/resolve/283246c06875a204ea6cc47d39576a4c090bbe75/titanet-s-tuned.onnx',
    size: 23844247,
    sha256: 'd48d8665ba3a21a66643587ea759b26c30bfce9b11daebc9446f21816bafd5fa'
  })
]);
export const speakerModelBytes = voiceModels.reduce((n, m) => n + m.size, 0);
