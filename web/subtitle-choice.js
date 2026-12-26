// Which subtitles a video starts with, before anyone touches the menu.
import { baseLanguage } from './languages.js';

/**
 * `saved.language` is the language last chosen in this browser: null after choosing Off, undefined when nobody has
 * chosen. `saved.forced` is false once someone turned forced subtitles off. Returns a track, or null for none.
 */
export function autoSubtitle(tracks, audioLanguage, saved) {
  if (saved.language) {
    const chosen = tracks.filter((s) => s.kind === 'text' && !s.forced);
    const match = chosen.find((s) => (s.language ?? 'und') === saved.language)
      ?? chosen.find((s) => baseLanguage(s.language) && baseLanguage(s.language) === baseLanguage(saved.language));
    if (match) return match;
  }

  const audio = baseLanguage(audioLanguage);
  if (saved.forced) {
    // The lines in another language, for people listening in this one. Text first: pictures have to be drawn into the
    // video, which converts all of it. A track that doesn't name its language is meant for the file's own audio.
    const forced = tracks.filter((s) => s.forced);
    const pick = (fits) => forced.find((s) => s.kind === 'text' && fits(s)) ?? forced.find(fits);
    const match = (audio && pick((s) => baseLanguage(s.language) === audio)) || pick((s) => !baseLanguage(s.language));
    if (match) return match;
  }

  // Many files mark a track as default only because it comes first, so that counts only when it translates the audio.
  if (saved.language === undefined && audio) {
    return tracks.find((s) => s.default && s.kind === 'text' && !s.forced && baseLanguage(s.language) && baseLanguage(s.language) !== audio) ?? null;
  }
  return null;
}
