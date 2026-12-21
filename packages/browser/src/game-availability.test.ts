// @vitest-environment happy-dom
import {describe, it, expect} from 'vitest';
import {requireAvailable, isUnavailable, unavailable} from '../../plugins/src/game-availability';
import {findBestPlay} from '../../plugins/src/auto-record';
import {transferHandlers} from 'comlink';
const page = (html: string, status = 200, path = '/maimai-mobile/record/') => ({url:'https://maimaidx-eng.com'+path, status, html});
describe('SEGA availability', () => {
  it('recognizes maintenance headings and redirects even with HTTP 200', () => {
    for (const html of ['<title>Maintenance</title>', '<h1>Under <b>maintenance</b></h1>', '<h2>Scheduled maintenance</h2>', '<h1>メンテナンス中</h1>']) {
      expect(() => requireAvailable(page(html))).toThrow('under maintenance');
    }
    expect(() => requireAvailable(page('',200,'/maintenance.html'))).toThrow('under maintenance');
  });
  it('handles unplanned HTTP failures without assuming a schedule', () => {
    for (const status of [429, 500, 502, 503, 504]) expect(() => requireAvailable(page('',status))).toThrow(`HTTP ${status}`);
    expect(isUnavailable(unavailable())).toBe(true);
    const transferred = new Error('safe transport failure'); transferred.name = 'GameSiteUnavailable';
    expect(isUnavailable(transferred)).toBe(true);
    const handler = transferHandlers.get('throw')!;
    // Verify the transport preserves the availability tag on thrown Errors.
    let received: unknown;
    try { handler.deserialize({isError:true,value:{name:'GameSiteUnavailable',message:'safe availability error',stack:''}}); }
    catch (error) { received = error; }
    expect(isUnavailable(received)).toBe(true);
  });
  it('does not mistake ordinary news or a normal login page for maintenance', () => {
    for (const html of ['<title>Login</title><p>Scheduled maintenance tomorrow</p>', '<h2>News</h2><a>maintenance notice</a>', '<h1>Test song</h1>', '<script>const template = "<h1>Under maintenance</h1>";</script><h1>Home</h1>', '<form id="sidForm"></form><h2>Maintenance notice</h2>', '<div class="player_rating_num_block"></div><h2>Maintenance notice</h2>']) expect(() => requireAvailable(page(html))).not.toThrow();
  });
  it('does not tell players to replay a song when the detail scan fails due to maintenance', async () => {
    const challenge = {game:'maimai' as const,song:'Test song',difficulty:'MASTER',chartType:'DX',startsAt:'2026-12-01T00:00:00+07:00',endsAt:'2027-01-01T00:00:00+07:00'};
    const list = page('<article>2026/12/08 23:34 Test song<form action="/maimai-mobile/record/playlogDetail/"><input name="idx" value="1"></form></article>');
    for (const fetchDetail of [async () => page('<h1>Under maintenance</h1>'), async () => page('',503), async () => {throw unavailable();}, async () => {throw Error('private transport detail');}]) {
      await expect(findBestPlay({challenge,page:list,fetchDetail})).rejects.toMatchObject({name:'GameSiteUnavailable'});
    }
    await expect(findBestPlay({challenge,page:page('<h1>Under maintenance</h1>'),fetchDetail:async()=>list})).rejects.toThrow('under maintenance');
  });
});
