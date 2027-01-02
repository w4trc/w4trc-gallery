// The copyright line at the bottom of every page. The year is always the current one.
(() => {
  const footer = document.createElement('footer');
  footer.className = 'site-copyright';
  footer.textContent = `© ${new Date().getFullYear()} Kingsport Amateur Radio Club. All rights reserved.`;
  document.body.append(footer);
})();
