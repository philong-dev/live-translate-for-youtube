/* Help / welcome page: fills in links and the current shortcut. */
'use strict';
const { LINKS } = YTLT;
const isUrl = (u) => /^https:\/\//.test(u || '');

if (new URLSearchParams(location.search).has('welcome')) document.getElementById('welcome').hidden = false;

if (isUrl(LINKS.donate)) {
  for (const a of document.querySelectorAll('.donate-link')) a.href = LINKS.donate;
  for (const el of document.querySelectorAll('.donate-text')) el.hidden = false;
}

if (isUrl(LINKS.source)) {
  document.getElementById('privacyLink').href = `${LINKS.source}/blob/main/PRIVACY.md`;
  document.getElementById('issuesLink').href = `${LINKS.source}/issues`;
}

if (chrome.commands && chrome.commands.getAll) {
  chrome.commands.getAll((commands) => {
    const cmd = commands.find((c) => c.name === 'toggle-translation');
    document.getElementById('shortcut').textContent = (cmd && cmd.shortcut) || 'not set';
  });
}
