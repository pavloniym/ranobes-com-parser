import { load } from 'cheerio';
import { fetchPage, mapGenres, mapLanguage, readChapterContent } from './ranobes.js';

const origin = 'https://ranobelib.me';
const api = 'https://api.cdnlibs.org/api/manga/';
const headers = { Accept: 'application/json', 'Site-Id': '3', Referer: `${origin}/` };
const bookFields = ['summary', 'authors', 'genres', 'tags', 'publisher'];
const catalogues = new Map();

export function isRanobeLib(url) {
  return ['ranobelib.me', 'www.ranobelib.me'].includes(new URL(url).hostname);
}

export function ranobeLibUrl(value, base) {
  const url = new URL(value, base);
  if (!isRanobeLib(url) || url.protocol !== 'https:' || url.port || url.username || url.password) {
    throw new Error(`Ожидался HTTPS-адрес RanobeLib: ${url.href}`);
  }
  url.hostname = 'ranobelib.me';
  url.hash = '';
  return url.href;
}

function readUrl(value) {
  const url = new URL(ranobeLibUrl(value));
  const match = /^\/ru\/(?:book\/)?([\w-]+)(?:\/read\/v(\d+)\/c(\d+(?:\.\d+)?))?\/?$/u.exec(url.pathname);
  if (!match) throw new Error(`Не удалось распознать адрес произведения или главы RanobeLib: ${url.href}`);
  const [, slug, volume, number] = match;
  const branch = url.searchParams.get('bid');
  if (branch !== null && !/^\d+$/u.test(branch)) {
    throw new Error(`Некорректный номер ветки перевода RanobeLib: ${branch}`);
  }
  return { slug, volume, number, branch };
}

function bookUrl(slug) {
  return `${origin}/ru/book/${slug}`;
}

function chapterUrl(slug, volume, number, branch) {
  return `${bookUrl(slug)}/read/v${volume}/c${number}?bid=${branch}`;
}

async function request(slug, path = '', params = new URLSearchParams()) {
  const url = new URL(`${encodeURIComponent(slug)}${path}`, api);
  url.search = params.toString();
  const response = await fetchPage(url, headers);
  const payload = await response.json();
  if (!payload?.data) throw new Error(`RanobeLib не вернул данные: ${url.href}`);
  return payload.data;
}

function textAttribute(value) {
  return String(value).replace(/[&<>"']/gu, character => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  })[character]);
}

const proseTags = {
  paragraph: 'p', heading: 'h3', blockquote: 'blockquote', bulletList: 'ul', orderedList: 'ol',
  listItem: 'li', codeBlock: 'p',
};

function proseHtml(node) {
  if (node.type === 'text') {
    const text = textAttribute(node.text ?? '');
    const href = node.marks?.find(mark => mark.type === 'link')?.attrs?.href;
    return href?.startsWith('#') ? `<a href="${textAttribute(href)}">${text}</a>` : text;
  }
  if (node.type === 'hardBreak' || node.type === 'horizontalRule') return '<br>';
  const content = (node.content ?? []).map(proseHtml).join('');
  const tag = Object.hasOwn(proseTags, node.type) ? proseTags[node.type] : undefined;
  const id = typeof node.attrs?.id === 'string' ? ` id="${textAttribute(node.attrs.id)}"` : '';
  return tag ? `<${tag}${id}>${content}</${tag}>` : content;
}

function renderContent(value) {
  if (typeof value === 'string') return value;
  return value?.type === 'doc' ? proseHtml(value) : '';
}

function names(values = []) {
  return [...new Set((values ?? []).map(value => value.rus_name || value.name).filter(Boolean))];
}

export async function loadRanobeLibBook(url) {
  const { slug, number } = readUrl(url);
  if (number !== undefined) throw new Error('Введи ссылку на карточку произведения RanobeLib.');
  const book = await request(slug, '', new URLSearchParams(bookFields.map(field => ['fields[]', field])));
  const title = book.rus_name || book.name;
  if (!title || !book.id || !book.slug_url || book.site !== 3) {
    throw new Error(`Не найдена карточка произведения RanobeLib: ${url}`);
  }

  const $ = load(renderContent(book.summary));
  $('script, style, iframe').remove();
  $('p, br, li').after('\n');
  const annotation = $('body').text().split(/\n+/u).map(line => line.replace(/\s+/gu, ' ').trim()).filter(Boolean);
  const genreLabels = names(book.genres);
  const sourceLanguageName = book.type?.label;
  return {
    url: bookUrl(book.slug_url), source: 'RanobeLib', sourceId: book.id,
    title, originalTitle: book.name || book.eng_name, authors: names(book.authors),
    translators: [], publishers: names(book.publisher), year: book.releaseDateString?.match(/\b\d{4}\b/u)?.[0],
    sourceLanguageName, sourceLanguage: mapLanguage(sourceLanguageName), language: 'ru',
    genres: mapGenres(genreLabels), genreLabels, keywords: [...new Set([...genreLabels, ...names(book.tags)])],
    annotation, cover: book.cover?.default || book.cover?.thumbnail,
  };
}

async function loadCatalogue(slug) {
  if (!catalogues.has(slug)) {
    const list = await request(slug, '/chapters');
    if (!Array.isArray(list)) throw new Error('RanobeLib вернул оглавление в неизвестном формате.');
    catalogues.set(slug, list);
  }
  return catalogues.get(slug);
}

export async function loadRanobeLibChapter(url, metadata) {
  const { slug, volume, number, branch } = readUrl(url);
  if (number === undefined || !/^\d+$/u.test(number) || Number(number) < 1 || !Number.isSafeInteger(Number(number))) {
    throw new Error('Введи ссылку RanobeLib на главу с целым положительным номером.');
  }
  const canonical = readUrl(metadata.url).slug;
  if (slug !== canonical && slug !== canonical.replace(/^\d+--/u, '')) {
    throw new Error(`Глава не относится к выбранному произведению: ${url}`);
  }
  const params = new URLSearchParams({ number, volume });
  if (branch !== null) params.set('branch_id', branch);
  const data = await request(canonical, '/chapter', params);
  const selected = String(data.branch_id);
  if (String(data.manga_id) !== String(metadata.sourceId) || String(data.volume) !== volume
    || String(data.number) !== number || !/^\d+$/u.test(selected) || (branch !== null && selected !== branch)) {
    throw new Error(`RanobeLib вернул другую главу или ветку перевода: ${url}`);
  }

  const html = renderContent(data.content);
  if (!html.trim()) throw new Error(`Текст главы недоступен на RanobeLib: ${url}`);
  const pageUrl = chapterUrl(canonical, volume, number, selected);
  const title = `Глава ${number}${data.name ? `: ${data.name}` : ''}`;
  const $ = load(`<article id="chapter-content">${html}</article>`);
  const chapter = readChapterContent($, $('#chapter-content'), Number(number), title, pageUrl);
  const catalogue = await loadCatalogue(canonical);
  const hasBranch = entry => entry.branches?.some(item => String(item.branch_id) === selected);
  const currentIndex = catalogue.findIndex(entry => (
    String(entry.volume) === volume && String(entry.number) === number && hasBranch(entry)
  ));
  if (currentIndex < 0) throw new Error(`Глава не найдена в оглавлении RanobeLib: ${pageUrl}`);
  const candidates = catalogue.slice(currentIndex + 1).filter(entry => (
    String(entry.number) === String(Number(number) + 1)
    && hasBranch(entry)
  ));
  const next = candidates.find(entry => String(entry.volume) === volume) ?? candidates[0];
  return {
    pageUrl, translators: names(data.teams),
    chapter: {
      ...chapter, seriesUrl: metadata.url,
      next: next && chapterUrl(canonical, next.volume, next.number, selected),
    },
  };
}
