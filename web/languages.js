// Checkpoint codes can identify a writing convention or dialect, not a BCP 47 tag.
const variants = {
  ar: ['Arabic (Modern Standard)', 'Арабский (литературный)'],
  'ar-Gulf': ['Arabic (Gulf)', 'Арабский (Персидский залив)'],
  'ar-Levantine': ['Arabic (Levantine)', 'Арабский (Левант)'],
  'no-Bokmål': ['Norwegian (Bokmål)', 'Норвежский (букмол)'],
  'no-Nynorsk': ['Norwegian (Nynorsk)', 'Норвежский (нюнорск)'],
  'ku-Kurmanji': ['Kurdish (Kurmanji)', 'Курдский (курманджи)'],
  'ku-Sorani': ['Kurdish (Sorani)', 'Курдский (сорани)'],
  sr: ['Serbian (Cyrillic)', 'Сербский (кириллица)'],
  sr_latn: ['Serbian (Latin)', 'Сербский (латиница)'],
  'uz-Latin-Russian': ['Uzbek (Latin) and Russian', 'Узбекский (лат.) и русский'],
  'zh-Hans': ['Chinese (Simplified)', 'Китайский (упрощённый)'],
  'zh-Hant': ['Chinese (Traditional)', 'Китайский (традиционный)']
};

export function languageNames(ui) {
  const names = new Intl.DisplayNames([ui], { type: 'language' });
  return code => {
    const label = variants[code]?.[ui === 'ru' ? 1 : 0] ?? names.of(code);
    return label[0].toUpperCase() + label.slice(1);
  };
}

export function locale(code) {
  const exact = {
    'no-Bokmål': 'nb', 'no-Nynorsk': 'nn', sr_latn: 'sr-Latn',
    'ku-Kurmanji': 'kmr', 'ku-Sorani': 'ckb', 'uz-Latin-Russian': 'uz-Latn',
    'ar-Gulf': 'ar', 'ar-Levantine': 'ar'
  };
  return exact[code] ?? code;
}
