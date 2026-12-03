// Runs before the app loads. Kept as a separate file (not inline) so the site can forbid inline scripts.
(function () {
  var theme = 'system';
  try {
    var prefs = JSON.parse(localStorage.getItem('teamtalk.prefs') || '{}');
    if (prefs.theme === 'light' || prefs.theme === 'dark') theme = prefs.theme;
  } catch (e) {
    // unreadable settings: follow the system theme
  }
  var dark = theme === 'dark' || (theme === 'system' && window.matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
})();
