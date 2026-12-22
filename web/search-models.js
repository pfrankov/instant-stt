// Only the language of the recording selects the checkpoint. No text,
// token IDs or filenames enter a URL. Each file has its own verified cache.
function checkpoint(id, repository, revision, weights, tokenizer) {
  const files = [weights, tokenizer].map(([size, sha256], i) => ({
    name: 'search-' + id + (i ? '-vocabulary' : '-weights'),
    url: 'https://huggingface.co/' + repository + '/resolve/' + revision + '/' +
      (i ? 'tokenizer.json' : 'model.safetensors'),
    size, sha256
  }));
  return { id, files, size: weights[0] + tokenizer[0] };
}

const russian = checkpoint('ru', 'BorisTM/starse', '631d686dfb773e745f234b7cff6b95636db35626',
  [8169544, '66d9dee585e3aa835e9bbb36f002d79e33a27a4567db708c80eae91fd60d76fd'],
  [3714602, 'fe9c4825b72936c65d0eed88ce38badf4e387846728109f499e25d592c6db61c']);
const english = checkpoint('en', 'minishlab/blink-8M-int8', '77b76fc18377f652b55eced0e361fe17f72ea71d',
  [7680088, '3d6747b061a4997f761821afeb3557432d4427bd7905390ebf2da58a1d31af36'],
  [718504, '37cd76732f3877bd1863b9dbc209984ebd70f8361e4e322f8d06426848e0ced1']);
const shared = checkpoint('multi', 'univo-models/static-similarity-mrl-multilingual-int8-128',
  'ee7c2cb71e6948246b2bf45ef47083d215d69f2a',
  [13552600, '73e3c5e5496b5ddf9070238139b701839d763a479ab8023ec25bc951f780b6fc'],
  [1715270, '88d69c30a2a4395cf169631e47f3c4fbb95d300650028d541ec531ed18eb0ff1']);

const supported = new Set(('ar bg ca cs da de el es et fa fi fr gl gu he hi hr hu hy id it ja ka ko ku ' +
  'lt lv mk mn mr ms my nb nl pl pt ro sk sl sq sr sv th tr uk ur vi zh').split(' '));

export function searchModelFor(code) {
  if (code === 'ru') return russian;
  if (code === 'en') return english;
  if (code === 'no-Bokmål' || supported.has(code.split(/[-_]/, 1)[0])) return shared;
}

export function meaningful(term) {
  // Keep numbers, literal punctuation and the first keystroke local to
  // substring search. A two-character CJK term can be a complete word.
  const cjk = /[\p{Script=Han}\p{Script=Hangul}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(term);
  return (term.match(/\p{L}/gu)?.length ?? 0) >= (cjk ? 2 : 3);
}
