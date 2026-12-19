/*
 * Libre WebUI
 * Copyright (C) 2025 Kroonen AI, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at:
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * Non-ASCII filenames and text from upload to download (issue #250,
 * discussion #246): multipart filenames decode as UTF-8 on every upload
 * route, names stored garbled by older releases are recognized, download
 * headers carry any name, and legacy-encoded text files are read correctly.
 */

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const dist = name =>
  pathToFileURL(path.join(repoRoot, 'backend', 'dist', name)).href;

const { createMultipartUpload } = await import(
  dist('utils/multipartUpload.js')
);
const {
  UNTRUSTED_CONTENT_CSP,
  boundFilenameBytes,
  contentDisposition,
  filenameStem,
  repairLatin1Mojibake,
} = await import(dist('utils/filenames.js'));
const { decodeTextBuffer, extractDocumentContentByType } = await import(
  dist('utils/documentExtraction.js')
);
const { default: express } = await import('express');
const { default: multer } = await import('multer');

const UKRAINIAN_NAME = 'Звіт за квартал (їжак, ґанок, є).docx';

/** Windows-1251 encoder built from the platform decoder's table. */
const encodeWindows1251 = text => {
  const decoder = new TextDecoder('windows-1251');
  const table = new Map();
  for (let byte = 0; byte < 256; byte += 1) {
    table.set(decoder.decode(Uint8Array.of(byte)), byte);
  }
  return Buffer.from(
    [...text].map(character => {
      const byte = table.get(character);
      assert.notEqual(byte, undefined, `no Windows-1251 byte for ${character}`);
      return byte;
    })
  );
};

const sourceFiles = directory =>
  readdirSync(directory).flatMap(entry => {
    const full = path.join(directory, entry);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return full.endsWith('.ts') ? [full] : [];
  });

/** Posts one raw multipart body, the way a browser encodes a File. */
const postMultipart = async (upload, dispositionParams) => {
  const app = express();
  app.post('/upload', upload.single('file'), (req, res) => {
    res.json({ originalname: req.file?.originalname ?? null });
  });
  const server = await new Promise(resolve => {
    const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
  });
  try {
    const boundary = '----libre-unicode-filenames';
    const body = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\nContent-Disposition: form-data; name="file"; ${dispositionParams}\r\nContent-Type: application/octet-stream\r\n\r\n`,
        'utf8'
      ),
      Buffer.from('payload'),
      Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8'),
    ]);
    return await new Promise((resolve, reject) => {
      const request = http.request(
        {
          host: '127.0.0.1',
          port: server.address().port,
          path: '/upload',
          method: 'POST',
          headers: {
            'Content-Type': `multipart/form-data; boundary=${boundary}`,
            'Content-Length': body.length,
          },
        },
        response => {
          let text = '';
          response.setEncoding('utf8');
          response.on('data', chunk => (text += chunk));
          response.on('end', () => resolve(JSON.parse(text).originalname));
        }
      );
      request.on('error', reject);
      request.end(body);
    });
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
};

test('every multipart upload route is built by the UTF-8 factory', () => {
  const factory = path.join(
    repoRoot,
    'backend',
    'src',
    'utils',
    'multipartUpload.ts'
  );
  const offenders = sourceFiles(path.join(repoRoot, 'backend', 'src'))
    .filter(file => file !== factory)
    .filter(file => /\bmulter\s*\(/.test(readFileSync(file, 'utf8')))
    .map(file => path.relative(repoRoot, file));
  assert.deepEqual(
    offenders,
    [],
    'call createMultipartUpload() instead of multer() so filenames decode as UTF-8'
  );
});

test('a raw UTF-8 multipart filename arrives intact, and plain multer garbles it', async () => {
  const storage = multer.memoryStorage();
  const params = `filename="${UKRAINIAN_NAME}"`;
  // Control: the default decoder is what produced the reported mojibake,
  // which proves this request shape exercises the bug.
  const garbled = await postMultipart(multer({ storage }), params);
  assert.notEqual(garbled, UKRAINIAN_NAME);
  assert.equal(repairLatin1Mojibake(garbled), UKRAINIAN_NAME);

  assert.equal(
    await postMultipart(createMultipartUpload({ storage }), params),
    UKRAINIAN_NAME
  );
  assert.equal(
    await postMultipart(
      createMultipartUpload({ storage }),
      `filename*=UTF-8''${encodeURIComponent(UKRAINIAN_NAME).replace(
        /[()]/g,
        character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
      )}`
    ),
    UKRAINIAN_NAME
  );
  assert.equal(
    await postMultipart(
      createMultipartUpload({ storage }),
      'filename="plain report.pdf"'
    ),
    'plain report.pdf'
  );
});

test('stored latin1 misreads are recognized and real names are left alone', () => {
  const garbled = Buffer.from('Договір №17.pdf', 'utf8').toString('latin1');
  assert.equal(repairLatin1Mojibake(garbled), 'Договір №17.pdf');
  for (const genuine of [
    'café menu.txt',
    'Größe.csv',
    'report.pdf',
    'Звіт.pdf',
    '報告.pdf',
    '',
  ]) {
    assert.equal(repairLatin1Mojibake(genuine), genuine);
  }
});

test('Content-Disposition carries any filename without tripping Node header validation', () => {
  assert.equal(
    contentDisposition('report.pdf'),
    'attachment; filename="report.pdf"'
  );
  const ukrainian = contentDisposition('Звіт за квартал.pdf');
  assert.match(ukrainian, /^attachment; filename="[\x20-\x7e]+"; /);
  assert.ok(
    ukrainian.endsWith(
      `filename*=UTF-8''${encodeURIComponent('Звіт за квартал.pdf')}`
    )
  );
  assert.equal(
    contentDisposition('résumé.pdf', 'inline'),
    'inline; filename="resume.pdf"; filename*=UTF-8\'\'r%C3%A9sum%C3%A9.pdf'
  );
  const hostile = contentDisposition('a"b\\c\r\nSet-Cookie: x=1/../d%.txt');
  assert.ok(!/[\r\n]/.test(hostile));
  assert.match(hostile, /filename="a_b_cSet-Cookie: x=1_.._d_\.txt"/);
  assert.match(contentDisposition('   '), /filename="download"/);
  for (const name of [
    'Звіт.pdf',
    '報告書.xlsx',
    '🙂 notes.md',
    "Звіт (final)*'s.txt",
  ]) {
    const value = contentDisposition(name);
    assert.doesNotThrow(() =>
      http.validateHeaderValue('Content-Disposition', value)
    );
    const encoded = value.split("filename*=UTF-8''")[1];
    assert.equal(decodeURIComponent(encoded), name);
  }
});

test('files chosen by an uploader are served in a sandbox', () => {
  // Opened directly, a stored file must not run as a page of this site.
  assert.equal(UNTRUSTED_CONTENT_CSP, "default-src 'none'; sandbox");
  for (const file of ['documents.ts', 'channels.ts', 'notes.ts', 'media.ts']) {
    const source = readFileSync(
      path.join(repoRoot, 'backend', 'src', 'routes', file),
      'utf8'
    );
    assert.match(
      source,
      /Content-Security-Policy['"]?\s*[:,]\s*UNTRUSTED_CONTENT_CSP/,
      `${file} serves stored content with the sandbox policy`
    );
    assert.match(source, /X-Content-Type-Options/);
  }
});

test('export filename stems keep letters from every script', () => {
  assert.equal(filenameStem('Помічник', 'persona'), 'Помічник');
  assert.equal(filenameStem('My Bot!', 'persona'), 'My_Bot');
  assert.equal(filenameStem('हिन्दी सहायक', 'persona'), 'हिन्दी_सहायक');
  assert.equal(filenameStem('!!!', 'persona'), 'persona');
  assert.equal(
    filenameStem('Робочий календар', 'calendar', '-'),
    'Робочий-календар'
  );
  assert.equal(filenameStem('', 'calendar', '-'), 'calendar');
});

test('long non-Latin names are bounded to the blob store byte budget', () => {
  const long = `${'Договір '.repeat(40).trim()}.docx`;
  assert.ok(Buffer.byteLength(long, 'utf8') > 255);
  const bounded = boundFilenameBytes(long);
  assert.ok(Buffer.byteLength(bounded, 'utf8') <= 255);
  assert.ok(bounded.endsWith('.docx'));
  assert.ok(long.startsWith(bounded.slice(0, -'.docx'.length)));
  assert.ok(!bounded.includes('�'));
  assert.equal(boundFilenameBytes('Звіт.pdf'), 'Звіт.pdf');
  const emoji = boundFilenameBytes('🙂'.repeat(100), 10);
  assert.equal(emoji, '🙂🙂');
});

test('text uploads decode UTF-8, UTF-16 and legacy Windows code pages', async () => {
  const ukrainian =
    'Звіт про виконання бюджету за третій квартал.\nЇжак, ґанок, єнот, Київ.\n';
  const utf16le = Buffer.from(ukrainian, 'utf16le');
  const utf16be = Buffer.from(utf16le).swap16();
  const cases = [
    ['UTF-8', Buffer.from(ukrainian, 'utf8')],
    [
      'UTF-8 with BOM',
      Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(ukrainian)]),
    ],
    ['UTF-16LE with BOM', Buffer.concat([Buffer.from([0xff, 0xfe]), utf16le])],
    ['UTF-16BE with BOM', Buffer.concat([Buffer.from([0xfe, 0xff]), utf16be])],
    ['Windows-1251', encodeWindows1251(ukrainian)],
  ];
  for (const [label, buffer] of cases) {
    assert.equal(decodeTextBuffer(buffer), ukrainian, label);
  }

  const csv = encodeWindows1251('Назва;Сума\r\nПослуги;1200\r\n');
  const extracted = await extractDocumentContentByType(csv, 'csv');
  assert.equal(extracted.content, 'Назва;Сума\nПослуги;1200\n');

  const german = Buffer.from('Größe für die Straße, café', 'latin1');
  assert.equal(decodeTextBuffer(german), 'Größe für die Straße, café');

  // One damaged byte must not flip a whole UTF-8 file to a legacy page.
  const damaged = Buffer.concat([
    Buffer.from('Київ, Харків, Львів, Одеса, Дніпро ', 'utf8'),
    Buffer.from([0xff]),
    Buffer.from(' Запоріжжя', 'utf8'),
  ]);
  assert.equal(
    decodeTextBuffer(damaged),
    'Київ, Харків, Львів, Одеса, Дніпро � Запоріжжя'
  );
});
