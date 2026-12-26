// Language codes as media files write them: two letters, either kind of three letters, or with a region.

export const ISO2 = { eng: 'en', fre: 'fr', fra: 'fr', ger: 'de', deu: 'de', spa: 'es', ita: 'it', jpn: 'ja', kor: 'ko', chi: 'zh', zho: 'zh', rus: 'ru', por: 'pt', dut: 'nl', nld: 'nl', swe: 'sv', nor: 'no', dan: 'da', fin: 'fi', pol: 'pl', tur: 'tr', ara: 'ar', hin: 'hi', tha: 'th', vie: 'vi', ind: 'id', may: 'ms', msa: 'ms', heb: 'he', gre: 'el', ell: 'el', cze: 'cs', ces: 'cs', hun: 'hu', rum: 'ro', ron: 'ro', ukr: 'uk' };

/** "eng", "en-US" and "EN" are all "en". Null when the file doesn't say. */
export function baseLanguage(code) {
  const base = code?.toLowerCase().split(/[-_]/)[0];
  return !base || base === 'und' ? null : ISO2[base] ?? base;
}
