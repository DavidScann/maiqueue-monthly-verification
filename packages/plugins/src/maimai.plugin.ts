import { validateGameProof } from './game-proof';
import type { PluginConfig, RequestPermission, Handler, DomJson } from '@tlsn/plugin-sdk';

declare const __VERIFIER_URL__: string;
declare const __PROXY_URL__: string;
declare const navigateWindow: (url: string) => void;

const host = 'maimaidx-eng.com';
const home = `https://${host}/maimai-mobile/`;
const accountPath = '/maimai-mobile/friend/userFriendCode/';

const config: PluginConfig = {
  timeout: 30 * 60 * 1000,
  name: 'maimai DX NET Prover',
  description: 'Prove an authenticated maimai Friend Code and play record.',
  requests: [
    {
      method: 'GET',
      host,
      pathname: '/maimai-mobile/friend/userFriendCode/',
      verifierUrl: __VERIFIER_URL__,
    } satisfies RequestPermission,
    {
      method: 'GET',
      host,
      pathname: '/maimai-mobile/record/playlogDetail/',
      verifierUrl: __VERIFIER_URL__,
    } satisfies RequestPermission,
  ],
  urls: ['https://maimaidx-eng.com/maimai-mobile/*'],
};

const accountRegex =
  '<div\\s*class="see_through_block\\s*m_t_5\\s*m_b_5\\s*p_5\\s*t_c\\s*f_15">(?<accountId>\\d+)</div>';
const titleRegex =
  '<div\\s+class="basic_block m_5 m_t_17 m_r_60 p_5 p_l_10 f_13 break">[\\s\\S]{0,500}?</div>\\s*</div>\\s*[^<>]+</div>';
const difficultyRegex =
  'src="https://maimaidx-eng\\.com/maimai-mobile/img/diff_(?:basic|advanced|expert|master|remaster)\\.png"';
const typeRegex = 'src="https://maimaidx-eng\\.com/maimai-mobile/img/music_(?:dx|standard)\\.png"';
const achievementRegex =
  '<div\\s+class="playlog_achievement_txt t_r">\\d+<span\\s+class="f_20">\\.\\d{4}%</span></div>';
const dxScoreRegex = '<img\\s+src="https://maimaidx-eng\\.com/maimai-mobile/img/playlog/deluxscore\\.png"[^>]*>\\s*<div\\s+class="white p_r_5 f_15 f_r">[0-9,]+\\s*/\\s*[0-9,]+</div>';
const playedRegex = '<span\\s+class="v_b">\\d{4}/\\d{2}/\\d{2} \\d{2}:\\d{2}</span>';

const reveal = (regex: string): Handler => ({
  type: 'RECV',
  part: 'ALL',
  action: 'REVEAL',
  params: { type: 'regex', regex },
});

const onClick = async (): Promise<void> => {
  const pending = useState<boolean>('pending', false);
  const cookie = useState<string | null>('cookie', null);
  const recordUrl = useState<string | null>('recordUrl', null);
  const recordMethod = useState<string>('recordMethod', 'GET');
  const recordBody = useState<string>('recordBody', '');
  if (pending || !cookie || !recordUrl) return;
  setState('pending', true);
  try {
    const headers = {
      Cookie: cookie,
      Host: host,
      'User-Agent':
        'Mozilla/5.0 (Linux; Android 14; Pixel 8 Build/UQ1A.240205.004) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.6478.122 Mobile Safari/537.36',
      Accept: 'text/html',
      'Accept-Encoding': 'identity',
      Connection: 'close',
    };
    const common = {
      verifierUrl: __VERIFIER_URL__,
      proxyUrl: __PROXY_URL__ + host,
      maxSentData: 8192,
      maxRecvData: 65536,
    };
    const account = await prove(
      { url: `https://${host}${accountPath}`, method: 'GET', headers },
      {
        ...common,
        handlers: [
          { type: 'SENT', part: 'START_LINE', action: 'REVEAL' },
          { type: 'RECV', part: 'START_LINE', action: 'REVEAL' },
          reveal(accountRegex),
        ] satisfies Handler[],
      },
    );
    validateGameProof(account, `https://${host}${accountPath}`, [accountRegex]);
    const record = await prove(
      {
        url: recordUrl,
        method: recordMethod,
        headers: {
          ...headers,
          ...(recordMethod === 'POST'
            ? { 'Content-Type': 'application/x-www-form-urlencoded' }
            : {}),
        },
        ...(recordMethod === 'POST' ? { body: recordBody } : {}),
      },
      {
        ...common,
        handlers: [
          { type: 'SENT', part: 'START_LINE', action: 'REVEAL' },
          { type: 'RECV', part: 'START_LINE', action: 'REVEAL' },
          reveal(titleRegex),
          reveal(difficultyRegex),
          reveal(typeRegex),
          reveal(achievementRegex),
          reveal(dxScoreRegex),
          reveal(playedRegex),
        ] satisfies Handler[],
      },
    );
    validateGameProof(record, recordUrl, [
      titleRegex,
      difficultyRegex,
      typeRegex,
      achievementRegex,
      dxScoreRegex,
      playedRegex,
    ]);
    doneWithOverlay(
      JSON.stringify({ account, record, results: [...account.results, ...record.results] }),
    );
  } catch (error) {
    setState('error', error instanceof Error ? error.message : String(error));
  } finally {
    setState('pending', false);
  }
};

const openRecords = (): void => {
  navigateWindow(`${home}record/`);
};
const toggle = (): void => {
  setState('minimized', !useState<boolean>('minimized', false));
};

const main = (): DomJson => {
  const pending = useState<boolean>('pending', false);
  const cookie = useState<string | null>('cookie', null);
  const recordUrl = useState<string | null>('recordUrl', null);
  const error = useState<string>('error', '');
  const headers = useHeaders((all) => all.filter((h) => h.url.startsWith(`https://${host}/`)));
  const value = headers
    .slice()
    .reverse()
    .filter((h) => h.type === 'cookie')
    .flatMap((h) => h.requestHeaders)
    .find((h) => h.name.toLowerCase() === 'cookie')?.value;
  if (value && value !== cookie) setState('cookie', value);
  const selected = headers
    .slice()
    .reverse()
    .find(
      (h) =>
        h.url.startsWith(`${home}record/playlogDetail/`) &&
        (h.type === 'selected-record' || (h.type === 'navigation' && /[?&]idx=/.test(h.url))),
    );
  if (selected) {
    const method = selected.type === 'selected-record' ? selected.method : 'GET';
    const body = selected.requestHeaders.find((h) => h.name === 'X-Tlsn-Body')?.value || '';
    if (selected.url !== recordUrl) setState('recordUrl', selected.url);
    if (method !== useState<string>('recordMethod', 'GET')) setState('recordMethod', method);
    if (body !== useState<string>('recordBody', '')) setState('recordBody', body);
  }
  useEffect(() => {
    openWindow(home);
  }, []);
  if (useState<boolean>('minimized', false))
    return button({ onclick: 'toggle', style: { padding: '12px', backgroundColor: 'white' } }, [
      'Open maimai proof controls',
    ]);
  return div(
    {
      style: {
        width: '320px',
        padding: '18px',
        backgroundColor: 'white',
        boxShadow: '0 -2px 10px rgba(0,0,0,.2)',
        zIndex: '999999',
      },
    },
    [
      button({ onclick: 'toggle' }, ['maimai DX NET · Hide controls']),
      button({ onclick: 'openRecords' }, ['Open recent plays']),
      div({}, [
        recordUrl
          ? 'Play detail selected from this session'
          : 'Sign in, then open a recent play detail',
      ]),
      div({ style: { marginBottom: '12px', color: cookie ? '#155724' : '#721c24' } }, [
        cookie ? '✓ Session cookie detected locally' : '⚠ Log in through the game window first',
      ]),
      cookie && recordUrl
        ? button(
            { onclick: 'onClick', style: { padding: '12px', opacity: pending ? '0.5' : '1' } },
            [pending ? 'Generating proofs…' : 'Prove Friend Code + record'],
          )
        : div({}, ['Please log in and find your best available play detail to continue']),
      ...(error ? [div({ style: { color: '#b42318' } }, [error])] : []),
    ],
  );
};

export default { main, onClick, openRecords, toggle, config };
