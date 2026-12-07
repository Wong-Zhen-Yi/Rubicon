import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { parseEpisodeName, parseMovieName, parseSeasonFolder, sortTitle, subtitleLanguage } from '../src/parse.ts';
import { describe as describeFile, isInside } from '../src/scanner.ts';

test('movie names', () => {
  const cases: [string, string, number | null][] = [
    ['The Matrix (1999).mkv', 'The Matrix', 1999],
    ['The.Matrix.1999.1080p.BluRay.x264-GROUP.mkv', 'The Matrix', 1999],
    ['Blade Runner 2049 (2017).mp4', 'Blade Runner 2049', 2017],
    ['2001 A Space Odyssey 1968.mkv', '2001 A Space Odyssey', 1968],
    ['Colony [2015].mkv', 'Colony', 2015],
    ['[YTS.MX] Heat (1995) [1080p].mp4', 'Heat', 1995],
    ['Some_Home_Video.avi', 'Some Home Video', null],
    ['Arrival.2016.2160p.UHD.HDR10.mkv', 'Arrival', 2016],
  ];
  for (const [file, title, year] of cases) {
    assert.deepEqual(parseMovieName(file), { title, year }, file);
  }
});

test('episode names', () => {
  assert.deepEqual(parseEpisodeName('Severance.S01E03.In.Perpetuity.1080p.WEB.mkv'), {
    series: 'Severance', season: 1, episode: 3, episodeTitle: 'In Perpetuity', year: null,
  });
  assert.deepEqual(parseEpisodeName('Doctor Who (2005) - S02E10 - Love & Monsters.mkv'), {
    series: 'Doctor Who', season: 2, episode: 10, episodeTitle: 'Love & Monsters', year: 2005,
  });
  const x = parseEpisodeName('show 3x07.mkv');
  assert.equal(x.season, 3);
  assert.equal(x.episode, 7);
  const multi = parseEpisodeName('Show.S01E01E02.mkv');
  assert.equal(multi.episode, 1);
  assert.equal(multi.episodeTitle, null);
  assert.equal(parseEpisodeName('Test Show S01E01-E02.mkv').episodeTitle, null);
  assert.equal(parseEpisodeName('Test Show S01E01-02.mkv').episodeTitle, null);
  assert.equal(parseEpisodeName('Test Show.S01E01.1984.mkv').episodeTitle, '1984');
  assert.equal(parseEpisodeName('Test Show S01E01 - 12 Angry Robots.mkv').episodeTitle, '12 Angry Robots');
  const lead = parseEpisodeName('05 - The Return.mp4');
  assert.equal(lead.episode, 5);
  assert.equal(lead.episodeTitle, 'The Return');
  assert.equal(parseEpisodeName('Episode 12.mkv').episode, 12);
});

test('season folders', () => {
  assert.equal(parseSeasonFolder('Season 02'), 2);
  assert.equal(parseSeasonFolder('S3'), 3);
  assert.equal(parseSeasonFolder('Specials'), 0);
  assert.equal(parseSeasonFolder('Extras'), null);
});

test('sort titles ignore leading articles and sort numbers naturally', () => {
  const titles = ['The Zoo', 'Part 10', 'An Apple', 'Part 9'];
  assert.deepEqual(titles.sort((a, b) => sortTitle(a).localeCompare(sortTitle(b))), ['An Apple', 'Part 9', 'Part 10', 'The Zoo']);
});

test('subtitle languages from sidecar names', () => {
  assert.deepEqual(subtitleLanguage('Movie', 'Movie.en.srt'), { lang: 'en', forced: false });
  assert.deepEqual(subtitleLanguage('Movie', 'Movie.eng.forced.srt'), { lang: 'eng', forced: true });
  assert.deepEqual(subtitleLanguage('Movie', 'Movie.srt'), { lang: null, forced: false });
});

test('describe uses folder structure', () => {
  const root = path.join(path.sep, 'media', 'Shows');
  const ep = describeFile('shows', { root, file: path.join(root, 'The Bear (2022)', 'Season 2', 'The.Bear.S02E06.Fishes.mkv') });
  assert.equal(ep.series, 'The Bear');
  assert.equal(ep.seriesYear, 2022);
  assert.equal(ep.season, 2);
  assert.equal(ep.episode, 6);
  assert.equal(ep.title, 'Fishes');

  // No season marker in the name: the season folder decides.
  const ep2 = describeFile('shows', { root, file: path.join(root, 'Planet', 'Season 3', '04.mkv') });
  assert.equal(ep2.season, 3);
  assert.equal(ep2.episode, 4);
  assert.equal(ep2.title, 'Episode 4');

  const mroot = path.join(path.sep, 'media', 'Movies');
  const mv = describeFile('movies', { root: mroot, file: path.join(mroot, 'Heat (1995)', 'heat.mkv') });
  assert.deepEqual([mv.title, mv.year], ['Heat', 1995]);
});

test('isInside', () => {
  const root = path.join(path.sep, 'a', 'b');
  assert.equal(isInside(root, path.join(root, 'c.mkv')), true);
  assert.equal(isInside(root, path.join(path.sep, 'a', 'bc', 'd.mkv')), false);
  assert.equal(isInside(root, root), false);
});

test('describe keeps years from dotted library folder names', () => {
  const root = path.join(path.sep, 'synthetic');
  const movie = describeFile('movies', { root, file: path.join(root, 'Test.Movie.(2001)', 'video.mkv') });
  assert.deepEqual([movie.title, movie.year], ['Test Movie', 2001]);

  const episode = describeFile('shows', { root, file: path.join(root, 'Test.Show.(2002)', 'S01E01.mkv') });
  assert.deepEqual([episode.series, episode.seriesYear], ['Test Show', 2002]);
});
