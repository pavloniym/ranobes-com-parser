import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchPage, parseBook, parseChapter, siteUrl } from './ranobes.js';

function escapeXml(value) {
  return String(value)
    .replace(/[^\u0009\u000A\u000D\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/gu, '')
    .replace(/[&<>"']/gu, character => ({
      '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;',
    })[character]);
}

function element(tag, value) {
  return `<${tag}>${escapeXml(value)}</${tag}>`;
}

function paragraphXml(paragraphs, marks = []) {
  return paragraphs.map(paragraph => {
    const parts = paragraph.split(/\u0000(\d+)\u0000/u);
    const text = parts.map((part, index) => {
      if (index % 2 === 0) return escapeXml(part);
      const { id, label } = marks[Number(part)];
      return `<a l:href="#${id}" type="note">${escapeXml(label)}</a>`;
    }).join('');
    return `<p>${text}</p>`;
  }).join('');
}

function people(tag, names) {
  return names.map(name => `<${tag}>${element('nickname', name)}</${tag}>`).join('');
}

function textChapter(chapter) {
  const { title, annotation, paragraphs, notes, marks, comments } = chapter;
  const lines = [title, ...annotation, ...paragraphs];
  for (const comment of comments) lines.push(comment.title, ...comment.paragraphs);
  if (notes.length) {
    lines.push('Примечания');
    for (const note of notes) lines.push(`${note.referenceLabel} ${note.paragraphs.join('\n\n')}`);
  }
  return lines.join('\n\n').replace(/\u0000(\d+)\u0000/gu, (_, index) => marks[Number(index)].label) + '\n';
}

function commentsXml(comments) {
  return comments.map(comment => element('subtitle', comment.title) + paragraphXml(comment.paragraphs)).join('');
}

async function readCover(setting, book) {
  if (setting === false) return;
  let bytes;
  if (setting === 'auto') {
    if (!book.cover) throw new Error('В карточке нет обложки. Укажи путь к локальному JPEG или PNG.');
    const response = await fetchPage(new URL(book.cover, book.url));
    bytes = Buffer.from(await response.arrayBuffer());
  } else {
    bytes = await readFile(setting);
  }
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { id: 'cover.jpg', type: 'image/jpeg', bytes };
  }
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { id: 'cover.png', type: 'image/png', bytes };
  }
  throw new Error('Для обложки FB2 нужен файл JPEG или PNG.');
}

async function writeAtomic(path, contents) {
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, contents);
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true });
  }
}

async function readBookOptions() {
  const terminal = createInterface({ input: stdin, output: stdout });
  const lines = terminal[Symbol.asyncIterator]();

  async function ask(label, { fallback = '', parse = value => value } = {}) {
    while (true) {
      stdout.write(`${label}${fallback ? ` [${fallback}]` : ''}: `);
      const answer = await lines.next();
      if (answer.done) throw new Error('Ввод прерван. Сборка не запущена.');
      try {
        return parse(answer.value.trim() || fallback);
      } catch (error) {
        console.log(error.message);
      }
    }
  }

  function integer(value, minimum) {
    const number = Number(value);
    if (!/^\d+$/u.test(value) || !Number.isSafeInteger(number) || number < minimum) {
      throw new Error(`Введи целое число от ${minimum}.`);
    }
    return number;
  }

  function ranobesUrl(value) {
    if (!URL.canParse(value)) throw new Error('Введи полный URL страницы.');
    return siteUrl(value);
  }

  try {
    const bookUrl = await ask('Ссылка Ranobes на страницу произведения', { parse: ranobesUrl });
    const bookResponse = await fetchPage(bookUrl);
    const metadata = parseBook(await bookResponse.text(), siteUrl(bookResponse.url));
    console.log(`Произведение: ${metadata.title}${metadata.authors.length ? ` · ${metadata.authors.join(', ')}` : ''}`);

    const startUrl = await ask('Ссылка Ranobes на первую главу тома', { parse: ranobesUrl });
    const first = await downloadChapter(startUrl, metadata);
    console.log(`Начальная глава: ${first.chapter.number}`);
    const to = await ask('Номер конечной главы', { parse: value => integer(value, first.chapter.number) });
    const volumeNumber = await ask('Номер тома (Enter — пропустить)', {
      parse: value => value ? integer(value, 1) : undefined,
    });
    const title = await ask('Название выходной книги', {
      fallback: volumeNumber ? `${metadata.title}. Том ${volumeNumber}` : metadata.title,
    });
    const cover = await ask('Обложка (auto, путь к JPEG/PNG или «нет»)', {
      fallback: metadata.cover ? 'auto' : 'нет',
      parse: value => value.toLowerCase() === 'нет' ? false : value,
    });
    const outputDir = await ask('Каталог результата', { fallback: 'dist' });
    const safeTitle = title.replace(/[<>:"/\\|?*\p{Cc}]/gu, '_').replace(/[. ]+$/u, '') || 'book';
    const fileName = await ask('Имя выходного файла', {
      fallback: `${safeTitle}.fb2`,
      parse: value => {
        if (basename(value) !== value || /[\\\p{Cc}]/u.test(value) || !/^.+\.fb2$/iu.test(value)) {
          throw new Error('Укажи имя файла с расширением .fb2.');
        }
        return value;
      },
    });
    const delayMs = await ask('Пауза между запросами глав (мс)', {
      fallback: '1000',
      parse: value => integer(value, 0),
    });
    return { metadata, first, to, title, volumeNumber, cover, outputDir, fileName, delayMs };
  } finally {
    terminal.close();
  }
}

async function downloadChapter(url, metadata) {
  const response = await fetchPage(url);
  const pageUrl = siteUrl(response.url);
  const chapter = parseChapter(await response.text(), pageUrl, metadata.editors);
  if (chapter.seriesUrl !== metadata.url) {
    throw new Error(`Глава ${chapter.number} не относится к выбранному произведению: ${pageUrl}`);
  }
  return { chapter, pageUrl };
}

async function build(config) {
  const { metadata, first, title, volumeNumber, fileName, to } = config;
  const output = resolve(config.outputDir);
  const textDir = join(output, 'txt');
  const cover = await readCover(config.cover, metadata);
  await mkdir(textDir, { recursive: true });

  const firstUrl = first.pageUrl;
  const from = first.chapter.number;
  const sections = [];
  const notes = [];
  if (metadata.comments.length) {
    sections.push(`<section><title><p>Комментарии к произведению</p></title>${commentsXml(metadata.comments)}</section>`);
  }

  let { chapter, pageUrl } = first;
  for (let number = from; number <= to; number++) {
    if (chapter.number !== number) {
      throw new Error(`Ожидалась глава ${number}, получена глава ${chapter.number}: ${pageUrl}`);
    }

    const path = join(textDir, `${String(number).padStart(String(to).length, '0')}.txt`);
    await writeAtomic(path, textChapter(chapter));
    const annotation = chapter.annotation.length
      ? `<annotation>${paragraphXml(chapter.annotation, chapter.marks)}</annotation>` : '';
    sections.push(`<section id="chapter-${number}"><title>${element('p', chapter.title)}</title>${annotation}${paragraphXml(chapter.paragraphs, chapter.marks)}${commentsXml(chapter.comments)}</section>`);
    notes.push(...chapter.notes);
    console.log(`Глава ${number} · ${chapter.paragraphs.length} абз.`);

    if (number < to) {
      if (!chapter.next) throw new Error(`После главы ${number} нет ссылки на следующую главу.`);
      await sleep(config.delayMs);
      ({ chapter, pageUrl } = await downloadChapter(siteUrl(chapter.next, pageUrl), metadata));
    }
  }

  const date = new Date().toISOString().slice(0, 10);
  const titleInfo = [
    metadata.genres.map(genre => element('genre', genre)).join(''),
    people('author', metadata.authors.length ? metadata.authors : ['Не указан']),
    element('book-title', title),
    metadata.annotation.length && `<annotation>${paragraphXml(metadata.annotation)}</annotation>`,
    metadata.keywords.length && element('keywords', metadata.keywords.join(', ')),
    cover && `<coverpage><image l:href="#${cover.id}"/></coverpage>`,
    element('lang', metadata.language),
    metadata.sourceLanguage && element('src-lang', metadata.sourceLanguage),
    people('translator', metadata.translators),
    volumeNumber && `<sequence name="${escapeXml(metadata.title)}" number="${volumeNumber}"/>`,
  ].filter(Boolean).join('\n');
  const publishFields = [
    metadata.originalTitle && element('book-name', metadata.originalTitle),
    metadata.publishers.length && element('publisher', metadata.publishers.join(', ')),
    metadata.year && element('year', metadata.year),
  ].filter(Boolean).join('');
  const customInfo = [
    ['Название произведения на Ranobes', metadata.title],
    ['Жанры на Ranobes', metadata.genreLabels.join(', ')],
    ['Язык оригинала на Ranobes', metadata.sourceLanguageName],
  ].filter(([, value]) => value).map(([field, value]) => (
    `<custom-info info-type="${field}">${escapeXml(value)}</custom-info>`
  )).join('\n');
  const notesBody = notes.length
    ? `<body name="notes"><title><p>Примечания</p></title>${notes.map(note =>
      `<section id="${note.id}"><title>${element('p', note.referenceLabel)}</title>${paragraphXml(note.paragraphs)}</section>`
    ).join('\n')}</body>\n`
    : '';
  const binary = cover
    ? `<binary id="${cover.id}" content-type="${cover.type}">${cover.bytes.toString('base64')}</binary>\n` : '';
  const book = `<?xml version="1.0" encoding="UTF-8"?>
<FictionBook xmlns="http://www.gribuser.ru/xml/fictionbook/2.0" xmlns:l="http://www.w3.org/1999/xlink">
<description>
<title-info>
${titleInfo}
</title-info>
<document-info>
<author><nickname>ranobes-com-parser</nickname></author>
<program-used>ranobes-com-parser</program-used>
<date value="${date}">${date}</date>
${[metadata.url, firstUrl].map(link => element('src-url', link)).join('\n')}
${element('id', randomUUID())}
<version>1.0</version>
</document-info>
${publishFields ? `<publish-info>${publishFields}</publish-info>` : ''}
${customInfo}
</description>
<body>
<title>${element('p', title)}</title>
${sections.join('\n')}
</body>
${notesBody}${binary}</FictionBook>
`;
  const bookPath = join(output, fileName);
  await writeAtomic(bookPath, book);
  console.log(`FB2 · ${to - from + 1} гл. · ${bookPath}`);
}

try {
  await build(await readBookOptions());
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
