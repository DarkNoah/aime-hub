export const eastmoneyFuturesNewsUrl = 'https://qhweb.eastmoney.com/news';

/** Match the public futures news section, including a pasted link with tracking parameters. */
export function isEastmoneyFuturesNews(value: string) {
  const url = URL.canParse(value) ? new URL(value) : null;
  return (
    !!url &&
    !url.username &&
    !url.password &&
    url.origin === 'https://qhweb.eastmoney.com' &&
    /^\/news\/?$/.test(url.pathname)
  );
}
