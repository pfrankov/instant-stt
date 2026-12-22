import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pageLanguage } from '../web/i18n.js';

test('the first browser preference decides the UI and initial recording language', () => {
  for (const tag of ['ru', 'ru-RU', 'RU-kz', 'ru-Cyrl-RU']) {
    assert.equal(pageLanguage({languages:[tag,'en'], language:'en-US'}), 'ru');
  }
  for (const tag of ['en', 'en-GB', 'en-US', 'uk-UA', 'de-DE', 'ar', 'rua', 'fr-CA']) {
    assert.equal(pageLanguage({languages:[tag,'ru'], language:'ru'}), 'en');
  }
  assert.equal(pageLanguage({languages:[], language:'ru-RU'}), 'ru');
  assert.equal(pageLanguage({language:'ru'}), 'ru');
  assert.equal(pageLanguage({}), 'en');
});
