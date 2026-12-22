(async () => {
  try {
    const launch = new URLSearchParams(location.hash.slice(1));
    const ticket = launch.get('ticket');
    if (!ticket) throw Error('This link is missing its challenge ticket. Return to maiqueue and start verification.');
    const response = await fetch('/challenge/ticket', {
      method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({ticket}), cache: 'no-store',
    });
    if (!response.ok) throw Error('This link has expired. Return to maiqueue and start again.');
    const {challenge, browserAvailable, returnUrl} = await response.json();
    if (returnUrl) document.getElementById('return').href = returnUrl;
    document.getElementById('chart').textContent = [challenge.song, challenge.difficulty, challenge.game === 'maimai' ? challenge.chartType : null].filter(Boolean).join(' · ');
    if (!browserAvailable) throw Error('Browser verification is unavailable. Return to maiqueue and try again later.');
    const browser = document.getElementById('browser');
    browser.href = '/browser/#ticket=' + encodeURIComponent(ticket) + (launch.get('app') === '1' ? '&app=1' : '');
    browser.hidden = false;
  } catch (error) {
    document.getElementById('chart').textContent = 'Challenge unavailable';
    document.getElementById('error').textContent = error.message;
  }
})();
