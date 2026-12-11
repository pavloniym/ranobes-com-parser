import { randomUUID } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { basename, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { stdin, stdout } from 'node:process';
import { setTimeout as sleep } from 'node:timers/promises';
import { fetchPage, parseBook, parseChapter, siteUrl } from './ranobes.js';
import { createBookFolder, readJson, readOptional, writeAtomic } from './book-storage.js';
import { isRanobeLib, loadRanobeLibBook, loadRanobeLibChapter, ranobeLibUrl } from './ranobelib.js';

function sourceUrl(value, base) {
  const url = new URL(value, base);
  return isRanobeLib(url) ? ranobeLibUrl(url) : siteUrl(url);
}

async function loadBook(url) {
  if (isRanobeLib(url)) return loadRanobeLibBook(url);
  const response = await fetchPage(url);
  return parseBook(await response.text(), siteUrl(response.url));
}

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
  const { title, annotation, paragraphs, notes, marks } = chapter;
  const lines = [title, ...annotation, ...paragraphs];
  if (notes.length) {
    lines.push('Примечания');
    for (const note of notes) lines.push(`${note.referenceLabel} ${note.paragraphs.join('\n\n')}`);
  }
  return lines.join('\n\n').replace(/\u0000(\d+)\u0000/gu, (_, index) => marks[Number(index)].label) + '\n';
}

async function readCover(setting, book, folder) {
  if (setting === false) return;
  const path = join(folder, '.state', 'cover');
  let bytes = await readOptional(path);
  if (!bytes) {
    const downloaded = await downloadCover(setting, book);
    coverInfo(downloaded);
    bytes = await writeAtomic(path, downloaded, { createOnly: true }) ? downloaded : await readFile(path);
  }
  return coverInfo(bytes);
}

async function downloadCover(setting, book) {
  if (setting === 'auto') {
    if (!book.cover) throw new Error('В карточке нет обложки. Укажи путь к локальному JPEG или PNG.');
    const headers = isRanobeLib(book.url) ? { Referer: `${new URL(book.url).origin}/` } : undefined;
    const response = await fetchPage(new URL(book.cover, book.url), headers);
    return Buffer.from(await response.arrayBuffer());
  }
  return readFile(setting);
}

function coverInfo(bytes) {
  if (bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))) {
    return { id: 'cover.jpg', type: 'image/jpeg', bytes };
  }
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) {
    return { id: 'cover.png', type: 'image/png', bytes };
  }
  throw new Error('Для обложки FB2 нужен файл JPEG или PNG.');
}

function isFb2FileName(value) {
  return typeof value === 'string' && basename(value) === value
    && !/[\\\p{Cc}]/u.test(value) && /^.+\.fb2$/iu.test(value);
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

  function inputUrl(value) {
    if (!URL.canParse(value)) throw new Error('Введи полный URL страницы.');
    return sourceUrl(value);
  }

  try {
    const bookUrl = await ask('Ссылка Ranobes или RanobeLib на страницу произведения', { parse: inputUrl });
    const metadata = await loadBook(bookUrl);
    console.log(`Произведение: ${metadata.title}${metadata.authors.length ? ` · ${metadata.authors.join(', ')}` : ''}`);

    const startUrl = await ask('Ссылка на первую главу тома', { parse: inputUrl });
    const first = await downloadChapter(startUrl, metadata);
    if (first.translators) metadata.translators = first.translators;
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
        if (!isFb2FileName(value)) {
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
  const fromLib = isRanobeLib(url);
  if (fromLib !== isRanobeLib(metadata.url)) {
    throw new Error('Ссылки на произведение и главу должны быть с одного сайта.');
  }
  if (fromLib) return loadRanobeLibChapter(url, metadata);

  const response = await fetchPage(url);
  const pageUrl = siteUrl(response.url);
  const chapter = parseChapter(await response.text(), pageUrl);
  if (chapter.seriesUrl !== metadata.url) {
    throw new Error(`Глава ${chapter.number} не относится к выбранному произведению: ${pageUrl}`);
  }
  return { chapter, pageUrl };
}

function checkpointPath(folder, number) {
  return join(folder, '.state', `${number}.json`);
}

async function readChapter(folder, number) {
  const path = checkpointPath(folder, number);
  const contents = await readOptional(path, 'utf8');
  return contents === undefined ? undefined : readJson(path, contents);
}

async function saveChapter(folder, number, entry) {
  if (entry.chapter.number !== number) {
    throw new Error(`Ожидалась глава ${number}, получена глава ${entry.chapter.number}: ${entry.pageUrl}`);
  }
  const created = await writeAtomic(checkpointPath(folder, number), JSON.stringify(entry), { createOnly: true });
  return created ? entry : await readChapter(folder, number);
}

async function startBook(options) {
  const { outputDir, first, metadata, cover, ...settings } = options;
  const root = resolve(outputDir);
  const { id, folder } = await createBookFolder(root);
  const config = {
    ...settings,
    version: 1,
    id,
    documentId: randomUUID(),
    date: new Date().toISOString().slice(0, 10),
    from: first.chapter.number,
    firstUrl: first.pageUrl,
    cover: cover === false || cover === 'auto' ? cover : resolve(cover),
    metadata,
  };
  await writeAtomic(join(folder, 'book.json'), JSON.stringify(config, null, 2) + '\n');
  console.log(`Книга №${id} · ${folder}`);
  const rootArgument = root === resolve('dist') ? '' : ` '${root.replaceAll("'", "'\\''")}'`;
  console.log(`Продолжить: npm run resume-book -- ${id}${rootArgument}`);
  await saveChapter(folder, config.from, first);
  await buildBook(folder, config);
}

async function resumeBook(id, root = 'dist') {
  if (!/^[1-9]\d*$/u.test(id ?? '') || !Number.isSafeInteger(Number(id))) {
    throw new Error('Запуск: npm run resume-book -- <номер книги> [каталог книг]');
  }
  const folder = resolve(root, id);
  const path = join(folder, 'book.json');
  const contents = await readOptional(path, 'utf8');
  if (contents === undefined) throw new Error(`Не найдена книга №${id}: ${path}`);
  const config = readJson(path, contents);
  if (config?.version !== 1 || config.id !== Number(id) || !isFb2FileName(config.fileName)
    || !Number.isSafeInteger(config.from) || !Number.isSafeInteger(config.to)
    || config.from < 1 || config.to < config.from) {
    throw new Error(`Неподдерживаемое состояние книги: ${path}`);
  }
  console.log(`Книга №${id} · ${folder}`);
  await buildBook(folder, config);
}

async function buildBook(folder, config) {
  const { firstUrl, from, title, volumeNumber, fileName, to, date, documentId } = config;
  const { metadata } = config;
  const cover = await readCover(config.cover, metadata, folder);
  const textDir = join(folder, 'txt');
  await mkdir(textDir, { recursive: true });
  const sections = [];
  const notes = [];

  let previous;
  let downloaded = false;
  for (let number = from; number <= to; number++) {
    let entry = await readChapter(folder, number);
    if (!entry) {
      if (!downloaded) console.log(`Загрузка с главы ${number}.`);
      let url = firstUrl;
      if (previous) {
        await sleep(config.delayMs);
        if (!previous.chapter.next && !downloaded) {
          const refreshed = await downloadChapter(previous.pageUrl, metadata);
          if (refreshed.chapter.number !== previous.chapter.number) {
            throw new Error(`Ожидалась глава ${previous.chapter.number}, получена глава ${refreshed.chapter.number}: ${refreshed.pageUrl}`);
          }
          previous = refreshed;
          if (previous.chapter.next) await sleep(config.delayMs);
        }
        if (!previous.chapter.next) throw new Error(`После главы ${number - 1} нет ссылки на следующую главу.`);
        url = sourceUrl(previous.chapter.next, previous.pageUrl);
      }
      entry = await saveChapter(folder, number, await downloadChapter(sourceUrl(url), metadata));
      downloaded = true;
      console.log(`Глава ${number} · ${entry.chapter.paragraphs.length} абз.`);
    }
    const { chapter } = entry;
    if (chapter.number !== number) {
      throw new Error(`Повреждено состояние главы ${number}: ${checkpointPath(folder, number)}`);
    }

    const path = join(textDir, `${String(number).padStart(String(to).length, '0')}.txt`);
    const text = textChapter(chapter);
    // Older checkpoints may have included discussion posts in their TXT exports.
    const existing = chapter.comments?.length ? await readOptional(path, 'utf8') : undefined;
    if (existing !== text) {
      await writeAtomic(path, text, { createOnly: existing === undefined });
    }
    const annotation = chapter.annotation.length
      ? `<annotation>${paragraphXml(chapter.annotation, chapter.marks)}</annotation>` : '';
    sections.push(`<section id="chapter-${number}"><title>${element('p', chapter.title)}</title>${annotation}${paragraphXml(chapter.paragraphs, chapter.marks)}</section>`);
    notes.push(...chapter.notes);
    previous = entry;
  }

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
  const source = metadata.source ?? 'Ranobes';
  const customInfo = [
    [`Название произведения на ${source}`, metadata.title],
    [`Жанры на ${source}`, metadata.genreLabels.join(', ')],
    [`Язык оригинала на ${source}`, metadata.sourceLanguageName],
  ].filter(([, value]) => value).map(([field, value]) => (
    `<custom-info info-type="${escapeXml(field)}">${escapeXml(value)}</custom-info>`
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
${element('id', documentId)}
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
  const bookPath = join(folder, fileName);
  await writeAtomic(bookPath, book);
  console.log(`FB2 · ${to - from + 1} гл. · ${bookPath}`);
}

try {
  const [command, ...args] = process.argv.slice(2);
  if (command === 'resume') {
    await resumeBook(...args);
  } else if (command === undefined) {
    await startBook(await readBookOptions());
  } else {
    throw new Error('Запуск: npm run build-book или npm run resume-book -- <номер книги> [каталог книг]');
  }
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
