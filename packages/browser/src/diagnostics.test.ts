// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from 'vitest';
import { findBestPlay, type PrivatePage } from '../../plugins/src/auto-record';
import { diagnostic, ProofFieldError } from '../../plugins/src/diagnostics';
import { preflightRecord } from './proof-fields';
import { reporter } from './diagnostics';
import { readRating } from './rating';

const challenge = {game: 'chunithm' as const, song: 'Fixture song', difficulty: 'MASTER', chartType: 'STD',
  startsAt: '2026-12-01T00:00:00Z', endsAt: '2027-01-01T00:00:00Z'};
const now = Date.parse('2026-12-10T10:00:00Z');
const base = 'https://chunithm-net-eng.com/mobile/record/';
const title = '<div class="play_musicdata_title">Fixture song</div>';
const level = '<img src="https://chunithm-net-eng.com/mobile/images/musiclevel_master.png">';
const score = '<div class="play_musicdata_score_text">1,007,235</div>';
const date = '<div class="box01 w420"><div class="box_inner01">2026/12/08 23:34</div></div>';
const good = title + level + score + date;
function list(n: number) {
  const html = Array.from({length: n}, (_, i) => '<article>2026/12/08 Fixture song<form method="POST" action="playlog/sendPlaylogDetail/">' +
    '<input name="idx" value="private-' + i + '"></form></article>').join('');
  return {url: base, html, status: 200};
}
function detail(html: string): PrivatePage {
  const page = {url: base + 'playlogDetail/', status: 200, html};
  try { preflightRecord(html, 'chunithm'); }
  catch (e) {
    if (e instanceof ProofFieldError) return {...page, preflight: e.detail};
    throw e;
  }
  return page;
}
afterEach(() => vi.unstubAllGlobals());

it('continues the sequence on reload and stores only a counter alongside existing history state', () => {
  const send = vi.fn().mockResolvedValue({status: 200});
  const entry = {state: {existing: true}, replaceState: vi.fn((state) => { entry.state = state; })};
  vi.stubGlobal('history', entry);
  vi.stubGlobal('fetch', send);
  reporter('same-ticket')('scan', diagnostic(good, 'score', 'multiple'));
  expect(entry.state).toEqual({existing: true, scoreDiagnosticSeq: 1});
  reporter('same-ticket')('preflight', diagnostic('', 'difficulty', 'missing'));
  expect(entry.state).toEqual({existing: true, scoreDiagnosticSeq: 2});
  expect(send.mock.calls.map(([, init]) => JSON.parse(init.body).seq)).toEqual([1, 2]);
  expect(entry.replaceState.mock.calls[1]).toEqual([entry.state, '']);
});

it('keeps reporting if history access is restricted', () => {
  const send = vi.fn().mockResolvedValue({status: 200});
  vi.stubGlobal('history', {get state() { throw Error('restricted'); }});
  vi.stubGlobal('fetch', send);
  const report = reporter('same-ticket');
  report('scan', diagnostic(good, 'score', 'multiple'));
  report('proof', diagnostic('', 'score', 'missing'));
  expect(send.mock.calls.map(([, init]) => JSON.parse(init.body).seq)).toEqual([1, 2]);
});

it('counts distinct CHUNITHM POST candidates once, including skipped plays and a restored winner', async () => {
  const pages = [good + score, good + score, good.replace(level, ''), good + date,
    good.replace(score, score.replace('1,007,235', '<span>1,007,235</span>'))];
  const report = vi.fn();
  const best = await findBestPlay({challenge, page: list(pages.length), now, report,
    fetchDetail: async ({fields}) => detail(pages[Number(fields.idx.split('-')[1])])});
  expect(best.raw).toBe(1007235);
  expect(report.mock.calls).toEqual([
    ...Array(2).fill(['scan', {field:'score', issue:'multiple', shape:'multiple_blocks'}]),
    ['scan', {field:'difficulty', issue:'missing', shape:'other'}],
    ['scan', {field:'play_time', issue:'multiple', shape:'multiple_blocks'}],
    ['preflight', {field:'score', issue:'invalid', shape:'nested'}],
  ]);
});

it('captures a new failure on restore, while ordinary exclusions and missing history stay quiet', async () => {
  const report = vi.fn();
  // The winner is opened first, so restoring it needs a fresh request.
  const pages = [good, good.replace('Fixture song','Wrong'), good.replace('master','expert'),
    good.replace('2026/12','2026/10'), good + title];
  await expect(findBestPlay({challenge, page: list(4), now, report,
    fetchDetail: async () => detail(pages.shift()!)})).rejects.toThrow('changed');
  await expect(findBestPlay({challenge, page: list(0), now, report,
    fetchDetail: async () => detail('')})).rejects.toThrow('No eligible');
  expect(report.mock.calls).toEqual([['scan', {field:'song_title', issue:'multiple', shape:'multiple_blocks'}]]);
});

it('distinguishes a score badge from other changes and ignores unrelated images', () => {
  expect(detail(good.replace(score, score.replace('1,007,235','<img src="newrecord.png">1,007,235'))).preflight?.shape).toBe('badge');
  expect(detail(good.replace(score, score.replace('1,007,235','<img src="unknown.png">1,007,235'))).preflight?.shape).toBe('extra_image');
  expect(detail(good.replace(score, '')).preflight).toEqual({field:'score', issue:'missing', shape:'other'});
  expect(detail(good + level).preflight).toEqual({field:'difficulty', issue:'multiple', shape:'multiple_blocks'});
  expect(diagnostic('<img src="deluxscore.png"><img src="newrecord.png">', 'dx_score', 'missing')).toEqual({field:'dx_score', issue:'invalid', shape:'badge'});
  const rating = '<div class="player_rating_num_block">private</div>';
  expect(() => readRating(rating + rating, 'chunithm')).toThrow('unambiguously');
});

it('sends only fixed categories and the ticket, retries with the same seq and ignores a failing collector', async () => {
  const send = vi.fn().mockRejectedValueOnce(Error('private error')).mockResolvedValue({status:503});
  vi.stubGlobal('fetch', send);
  const report = reporter('test-ticket');
  const more = {...diagnostic(good, 'score', 'multiple'), raw: 1007235, html: good, summary: 'private'};
  report('scan', more);
  await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(2));
  expect(send.mock.calls[0][1].body).toBe(send.mock.calls[1][1].body);
  const [path, init] = send.mock.calls[0];
  expect(path).toBe('/challenge/diagnostic');
  expect(init).toMatchObject({credentials:'omit', cache:'no-store', keepalive:true, redirect:'error', referrerPolicy:'no-referrer'});
  expect(JSON.parse(init.body)).toEqual({ticket:'test-ticket',seq:1,stage:'scan',field:'score',issue:'multiple',shape:'multiple_blocks'});
  send.mockResolvedValue({status:403});
  for (let n=0; n<200; n++) report('proof', diagnostic('', 'friend_code', 'missing'));
  await Promise.resolve();
  expect(send).toHaveBeenCalledTimes(193);
  expect(JSON.parse(send.mock.calls.at(-1)![1].body)).toMatchObject({seq:192,shape:'none'});
});
