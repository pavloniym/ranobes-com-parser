import { setTimeout as sleep } from 'node:timers/promises';
import { load } from 'cheerio';

const blockTags = new Set(['p', 'div', 'blockquote', 'li', 'ul', 'ol', 'h2', 'h3', 'h4', 'aside', 'section']);
const genreCodes = {
  'комедия': 'humor',
  'приключения': 'adventure',
  'ужасы': 'sf_horror',
  'фантастика': 'sf',
  'фэнтези': 'sf_fantasy',
  'экшн': 'sf_action',
};
const languageCodes = {
  'английский': 'en', english: 'en',
  'китайский': 'zh', chinese: 'zh',
  'корейский': 'ko', korean: 'ko',
  'японский': 'ja', japanese: 'ja',
  'русский': 'ru', russian: 'ru',
};
const annotationSelector = '[role="doc-abstract"], [itemprop="abstract"], .chapter-annotation';
const editorialSelector = '.author-note, .translator-note, [data-role="author-note"], [data-role="translator-note"]';
const noteSelector = '[role="doc-footnote"], [role="doc-endnote"], [epub\\:type="footnote"], [epub\\:type="endnote"], .footnote, .endnote';
const unwantedSelector = 'script, style, noscript, iframe, .adsbygoogle, button';

function normalize(text) {
  return text.replace(/\s+/gu, ' ').trim();
}

function chapterText(node, references) {
  if (references?.has(node)) return references.get(node);
  if (node.type === 'text') return node.data.replace(/\s+/gu, ' ');
  if (node.name === 'br') return '\n';
  const text = (node.children ?? []).map(child => chapterText(child, references)).join('');
  return blockTags.has(node.name) ? `\n\n${text}\n\n` : text;
}

function readParagraphs(nodes, references) {
  return nodes.map(node => chapterText(node, references)).join('\n\n')
    .split(/\n+/u).map(line => line.trim()).filter(Boolean);
}

export function siteUrl(value, base) {
  const url = new URL(value, base);
  if (url.protocol !== 'https:' || !['ranobes.com', 'www.ranobes.com'].includes(url.hostname)
    || url.port || url.username || url.password) {
    throw new Error(`Ожидался HTTPS-адрес Ranobes: ${url.href}`);
  }
  url.hostname = 'ranobes.com';
  url.hash = '';
  return url.href;
}

export async function fetchPage(url) {
  const request = () => fetch(url, { signal: AbortSignal.timeout(30_000) });
  let response = await request();
  if (response.status === 429 || response.status === 503) {
    const retryAfter = response.headers.get('retry-after');
    const delay = !retryAfter ? 10_000 : /^\d+$/u.test(retryAfter)
      ? Number(retryAfter) * 1000 : Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(delay) && delay <= 300_000) {
      const wait = Math.max(1000, delay);
      console.log(`Ranobes вернул HTTP ${response.status}. Повтор через ${Math.ceil(wait / 1000)} с.`);
      await response.body?.cancel();
      await sleep(wait);
      response = await request();
    }
  }
  if (!response.ok) {
    const retryAfter = response.headers.get('retry-after');
    const details = retryAfter ? ` (Retry-After: ${retryAfter})` : '';
    throw new Error(`HTTP ${response.status}${details}: ${url}`);
  }
  return response;
}

function editorComments($, editors) {
  const comments = [];
  $('#dle-comments-list .comment[itemtype$="/Comment"]').each((_, node) => {
    const comment = $(node);
    const profile = comment.find('[itemprop="author"] a[href*="/user/"]').first();
    const name = normalize(profile.text());
    const role = editors.get(name.toLowerCase());
    if (!role) return;
    const content = comment.find('.cm-text[itemprop="text"]').first().clone();
    content.find(unwantedSelector).remove();
    const paragraphs = readParagraphs(content.toArray());
    if (paragraphs.length) comments.push({ title: `Комментарий (${role}: ${name})`, paragraphs });
  });
  return comments;
}

export function parseBook(html, url) {
  const $ = load(html);
  const meta = name => $('meta[property="og:' + name + '"]').attr('content')?.trim();
  const heading = $('.r-fullstory h1.title').first().clone();
  const originalTitle = normalize(heading.find('.subtitle').text().replace(/^\s*[•·]\s*/u, ''));
  heading.find('.subtitle, [hidden]').remove();
  const title = meta('title') || normalize(heading.text());
  if (!heading.length || !title) throw new Error(`Не найдена карточка произведения: ${url}`);

  const details = $('.r-fullstory-spec');
  const links = selector => [...new Set(details.find(selector).toArray()
    .map(node => normalize($(node).text())).filter(Boolean))];
  const authors = links('a[href*="/tags/authors/"]');
  const translators = links('a[href*="/tags/translater/"], a[href*="/tags/translator/"]');
  const publishers = links('a[href*="/publisher/"]');
  const year = links('a[href*="/tags/year/"]').find(value => /^\d{4}$/u.test(value));
  const sourceLanguageName = links('a[href*="/tags/languages/"]')[0];
  const sourceLanguage = languageCodes[sourceLanguageName?.toLowerCase()];
  const genreLabels = $('[data-tv-field="genre"] a[href*="/tags/genre/"]').toArray()
    .map(node => normalize($(node).text())).filter(Boolean);
  const genres = [...new Set(genreLabels.map(label => genreCodes[label.toLowerCase()]).filter(Boolean))];
  const events = $('[data-tv-field="events"] a[href*="/tags/events/"]').toArray()
    .map(node => normalize($(node).text())).filter(Boolean);
  const keywords = [...new Set([...genreLabels, ...events, ...(meta('news_keywords') ?? '')
    .split(',').map(value => value.trim()).filter(Boolean)])];
  const description = $('#fs-info [itemprop="description"]').first().clone();
  description.find(unwantedSelector).remove();
  const annotation = readParagraphs(description.toArray());
  if (!annotation.length && meta('description')) annotation.push(meta('description'));

  const editors = new Map([
    ...authors.map(name => [name.toLowerCase(), 'автор']),
    ...translators.map(name => [name.toLowerCase(), 'переводчик']),
  ]);
  return {
    url: siteUrl(meta('url') || url, url),
    title, originalTitle, authors, translators, publishers, year, sourceLanguageName,
    sourceLanguage, genres: genres.length ? genres : ['unrecognised'], genreLabels, keywords,
    language: $('html').attr('lang') || 'ru',
    annotation,
    cover: meta('image') || $('.fs-poster-hit').attr('src'),
    editors,
    comments: editorComments($, editors),
  };
}

function noteReferences($, contentNodes, number) {
  const notes = [];
  const references = new Map();
  const marks = [];
  const targets = new Map();
  const ids = new Map($('[id]').toArray().map(node => [node.attribs.id, node]));
  contentNodes.find('a[href^="#"], [data-footnote], [data-note], .footnote-ref[title], .noteref[title]').each((_, node) => {
    const link = $(node);
    if (link.closest(noteSelector).length || link.is('a[role="doc-backlink"], a.footnote-backref')) return;
    let fragment = link.attr('href')?.slice(1);
    if (fragment?.includes('%')) {
      try { fragment = decodeURIComponent(fragment); } catch { /* Leave malformed IDs as written. */ }
    }
    const inline = link.attr('data-footnote') || link.attr('data-note')
      || (link.is('.footnote-ref, .noteref') && link.attr('title'));
    const target = ids.get(fragment);
    const isNote = link.is('[role="doc-noteref"], .footnote-ref, .noteref, sup a')
      || /^\[\d+\]$/u.test(normalize(link.text()))
      || (target && $(target).closest(noteSelector).length > 0)
      || /^(?:(?:footnote|note|ftn|fn)[-_:]?\d|_ftn\d)/iu.test(fragment ?? '');
    if (!inline && !(target && isNote)) return;

    const key = target ?? node;
    let note = targets.get(key);
    if (!note) {
      const content = target && $(target).clone();
      content?.find(`${unwantedSelector}, a[role="doc-backlink"], a.footnote-backref, a[href^="#fnref"], a[href^="#_ftnref"]`).remove();
      const paragraphs = content ? readParagraphs(content.toArray()) : [normalize(inline)];
      if (!paragraphs.some(Boolean)) return;

      note = { id: `note-${number}-${notes.length + 1}`, ordinal: notes.length + 1, paragraphs };
      notes.push(note);
      targets.set(key, note);
    }
    const label = normalize(link.text()) || `[${note.ordinal}]`;
    const index = references.size;
    references.set(node, `\u0000${index}\u0000`);
    note.referenceLabel ??= label;
    // The corresponding mark index is used for both the FB2 link and its TXT label.
    marks.push({ id: note.id, label });
  });

  for (const target of targets.keys()) {
    if (!references.has(target)) $(target).remove();
  }
  return { notes, references, marks };
}

function linkNumberedNotes(paragraphs, notes, marks, chapterNumber) {
  const start = paragraphs.findLastIndex(text => /^(?:Сноски|Примечания)(?: (?:автора|переводчика))?[:.]?$/iu.test(text));
  if (start < 1 || start === paragraphs.length - 1) return paragraphs;
  const definitions = paragraphs.slice(start + 1).map(text => /^(\[\d+\])\s+(.+)$/u.exec(text));
  if (definitions.some(match => !match) || new Set(definitions.map(match => match[1])).size !== definitions.length) {
    return paragraphs;
  }

  const story = paragraphs.slice(0, start);
  const links = new Map();
  const remaining = [];
  for (const [definition, label, content] of definitions) {
    if (!story.some(paragraph => paragraph.includes(label))) {
      remaining.push(definition);
      continue;
    }
    const id = `note-${chapterNumber}-${notes.length + 1}`;
    links.set(label, `\u0000${marks.length}\u0000`);
    marks.push({ id, label });
    notes.push({ id, referenceLabel: label, paragraphs: [content] });
  }
  const linked = story.map(text => text.replace(/\[\d+\]/gu, label => links.get(label) ?? label));
  return remaining.length ? linked.concat(paragraphs[start], remaining) : linked;
}

export function parseChapter(html, url, editors) {
  const $ = load(html);
  const heading = $('h1[itemprop="headline"]').first();
  const seriesLink = heading.find('a[rel="up"]').attr('href');
  heading.find('.category, [hidden]').remove();
  const title = normalize(heading.text());
  const match = /^(?:Глава\s*[:.]?\s*|Chapter\s+)(\d+)\b/iu.exec(title);
  const number = Number(match?.[1]);
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`Не удалось определить номер главы по заголовку «${title}»: ${url}`);
  }

  const article = $('#arrticle');
  if (article.length !== 1) throw new Error(`Не найден текст главы ${number}: ${url}`);
  const extra = article.siblings(`${annotationSelector}, ${editorialSelector}`);
  const contentNodes = article.add(extra);
  contentNodes.find(unwantedSelector).remove();
  const { notes, references, marks } = noteReferences($, contentNodes, number);
  const annotationNodes = article.find(annotationSelector)
    .add(extra.filter(annotationSelector).filter((_, node) => Boolean(node.parent)));
  const annotation = readParagraphs(annotationNodes.toArray(), references);
  annotationNodes.remove();
  const editorial = extra.filter(editorialSelector).filter((_, node) => Boolean(node.parent));
  article.find('[hidden]').not(editorialSelector).remove();
  const paragraphs = readParagraphs(article.toArray(), references);
  if (paragraphs.length && normalize(paragraphs[0]) === title) paragraphs.shift();
  if (!paragraphs.length) throw new Error(`Глава ${number} пуста: ${url}`);
  const linked = linkNumberedNotes(paragraphs, notes, marks, number);
  linked.push(...readParagraphs(editorial.toArray(), references));
  return {
    number, title, paragraphs: linked, annotation, notes, marks,
    seriesUrl: seriesLink && siteUrl(seriesLink, url),
    next: $('a#next[rel="next"]').attr('href'),
    comments: editorComments($, editors),
  };
}
