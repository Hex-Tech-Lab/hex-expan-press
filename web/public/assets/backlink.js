(function () {
  var links = document.querySelectorAll('a[data-books-link]');
  if (!links.length) return;
  // On the pay hosts (pay and the pay-test sandbox), /books is 404, so links stay on the absolute main-host URL.
  // On main/www/local/preview hosts, use the same-origin /books path with no referrer loop.
  var host = location.hostname.replace(/\.$/, '');
  if (host !== 'pay.expanpress.com' && host !== 'pay-test.expanpress.com') {
    links.forEach(function (a) {
      a.setAttribute('href', '/books');
    });
  }
})();
