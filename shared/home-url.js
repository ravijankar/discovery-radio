// On the home network (the page came from a .home address), reach WJC3 directly.
// radio.ravijankar.com is Cloudflare: from home, its audio would go out over the
// internet connection and back, and pause whenever that drops packets.
const PUBLIC = 'https://radio.ravijankar.com/';
const HOME = 'http://azuracast.home/';

export function homeUrl(url, host = globalThis.location?.hostname ?? '') {
  return host.endsWith('.home') && url?.startsWith(PUBLIC) ? HOME + url.slice(PUBLIC.length) : url;
}
