'use strict';
// Reading evidence files without AI: dates, field rules and file types.
const test = require('node:test'), assert = require('node:assert'), os = require('os'), fs = require('fs'), path = require('path');
process.env.NODE_ENV = 'test';
process.env.AEGIS_DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'aegis-reading-'));
const { normDate } = require('../server/lib/util');
const docread = require('../server/lib/docread');
const { heuristicExtract } = require('../server/evidence');

test('dates are read the way they are written, without moving a day', () => {
  const cases = {
    '12/31/2027': '2027-12-31', // US
    '31/12/2027': '2027-12-31', // day first: 31 cannot be a month
    '31.12.2027': '2027-12-31', '31-12-2027': '2027-12-31', '2027-12-31': '2027-12-31', '2027/12/31': '2027-12-31',
    'December 31, 2027': '2027-12-31', 'Dec 31 2027': '2027-12-31', '31 December 2027': '2027-12-31', '31-Dec-2027': '2027-12-31', '1st March 2026': '2026-03-01',
    '03/2027': '2027-03-31', '02/2028': '2028-02-29', 'March 2027': '2027-03-31', // month and year: end of the month
    '12/31/27': '2027-12-31', 46387: '2026-12-31', // two-digit year, spreadsheet serial
    '13/13/2027': null, '02/30/2027': null, '2027-02-30': null, '13/2027': null, nonsense: null, '': null,
  };
  for (const [input, want] of Object.entries(cases)) assert.equal(normDate(input), want, input);
});

test('field rules find the holder, not the training center, and the right dates', () => {
  const card = ['American Heart Association', 'BLS Provider', 'Training Center Name: City Hospital', 'Name: Priya Sharma',
    'Issue Date: 03/15/2025', 'Recommended Renewal Date: 03/2027', 'eCard Code: 2350ABCD1234', 'Date of Birth: 1990-05-02'].join('\n');
  const { fields: f } = heuristicExtract(card);
  assert.equal(f.holder_name, 'Priya Sharma');
  assert.equal(f.issued_on, '2025-03-15');
  assert.equal(f.expires_on, '2027-03-31');
  assert.equal(f.doc_number, '2350ABCD1234');
  assert.equal(f.doc_type, 'bls_card');

  const cert = 'Certificate of Completion\nThis certifies that PRIYA SHARMA has successfully completed\nBasic Life Support\nExpiration Date: 31 March 2027';
  const c = heuristicExtract(cert);
  assert.equal(c.fields.holder_name, 'PRIYA SHARMA'); assert.equal(c.confidence.holder_name, 0.8, 'a name from a sentence is never certain');
  assert.equal(c.fields.expires_on, '2027-03-31');

  const license = 'STATE OF CALIFORNIA\nBoard of Registered Nursing\nRegistered Nurse License\nLicensee: Maria Lopez\tLicense Number: RN 845221\nState: California\nExpires: 2027-06-30\nBirth Date: 1985-01-01';
  const l = heuristicExtract(license).fields;
  assert.equal(l.holder_name, 'Maria Lopez'); assert.equal(l.state, 'CA'); assert.equal(l.expires_on, '2027-06-30');
  assert.equal(l.issued_on, undefined, 'a birth date is not an issue date');
  assert.equal(l.doc_type, 'professional_license');

  // A table with labels in one column and values in the next, no colons (as PDFs from Word or a browser read).
  const table = heuristicExtract(['Professional License Record', 'Sarah Jenkins, RN', 'Document type\tProfessional license - Registered Nurse',
    'Name on document\tSarah Jenkins, RN', 'Document number\tRN-748291 (sample)', 'Issued\t15-01-2025', 'Expires\t31-12-2027',
    'State\tCA - California (sample)', 'Company\tExample Healthcare Staffing LLC (fictional)', 'Employee\tYes'].join('\n')).fields;
  assert.deepEqual(table, { holder_name: 'Sarah Jenkins, RN', doc_number: 'RN-748291', issued_on: '2025-01-15', expires_on: '2027-12-31', state: 'CA', entity_name: 'Example Healthcare Staffing LLC (fictional)', doc_type: 'professional_license' });

  const sameLine = heuristicExtract('Name: Jane Doe Issue Date: 01/05/2026 Expiration Date: 01/05/2028').fields;
  assert.equal(sameLine.holder_name, 'Jane Doe'); assert.equal(sameLine.issued_on, '2026-01-05'); assert.equal(sameLine.expires_on, '2028-01-05');
});

test('every document type is recognised by the words people title it with', () => {
  const titles = {
    'Professional license': 'professional_license', 'BLS card': 'bls_card', 'ACLS card': 'acls_card', 'TB screening': 'tb_screening',
    'Flu vaccination': 'flu_vaccine', 'Influenza vaccine record': 'flu_vaccine', 'Flu shot': 'flu_vaccine', 'Flu immunization': 'flu_vaccine',
    'Facility orientation': 'facility_orientation', 'Handbook acknowledgment': 'handbook_ack', 'Security training': 'security_training',
    'I-9 record': 'i9_record', 'Work authorization': 'work_authorization', 'Work Authorisation': 'work_authorization', 'Employment Authorization Document': 'work_authorization',
    'W-4': 'w4', 'Payroll filing receipt': 'payroll_filing_receipt',
  };
  for (const [title, want] of Object.entries(titles)) {
    const r = heuristicExtract(`SAMPLE DOCUMENT RECORD\n${title}\nName on document\tAva Thompson`);
    assert.equal(r.fields.doc_type, want, title); assert.equal(r.confidence.doc_type, 0.9, `${title}: only one type is named`);
  }
  assert.equal(heuristicExtract('Fluid balance chart').fields.doc_type, undefined, '"flu" must be a whole word');
});

test('uncertain readings are marked uncertain', () => {
  const ambiguous = heuristicExtract('ACLS Provider\nExpiration Date: 03/04/2027');
  assert.equal(ambiguous.fields.expires_on, '2027-03-04'); assert.ok(ambiguous.confidence.expires_on < 0.9);
  const twoTypes = heuristicExtract('Facility orientation checklist\nIncludes a BLS refresher');
  assert.equal(twoTypes.fields.doc_type, 'facility_orientation'); assert.ok(twoTypes.confidence.doc_type < 0.9);
});

test('file types: Word, web pages and unreadable files', async () => {
  const html = await docread.read(Buffer.from('<html><head><style>x{}</style></head><body><p>Name: Jane&nbsp;Doe</p><table><tr><td>Expires:</td><td>2027-01-01</td></tr></table></body></html>'), 'text/html', 'page.html');
  assert.equal(html.kind, 'html'); assert.match(html.text, /Name: Jane Doe/); assert.doesNotMatch(html.text, /<|style/);
  for (const [name, mime] of [['old.doc', 'application/msword'], ['photo.heic', 'image/heic'], ['x.zip', 'application/zip']]) {
    const r = await docread.read(Buffer.from('xx'), mime, name);
    assert.equal(r.kind, 'unsupported', name); assert.ok(r.note, name);
  }
  assert.equal((await docread.read(Buffer.from('not really a docx'), '', 'broken.docx')).kind, 'unsupported');
  const photo = await docread.read(Buffer.from([255, 216, 255]), 'application/octet-stream', 'card.JPG');
  assert.deepEqual([photo.kind, photo.images[0].mediaType], ['image', 'image/jpeg'], 'a picture the converter cannot open is sent as it is');
  assert.equal(docread.usable('ÿþ\u0001\u0002 ¤¤ ¤¤ ¤¤ ab'), '', 'font codes are not text');
});

test('real files saved from Word and from a browser are read the same way', async () => {
  const want = { holder_name: 'Sarah Jenkins, RN', doc_number: 'RN-748291', issued_on: '2025-01-15', expires_on: '2027-12-31', state: 'CA', doc_type: 'professional_license' };
  for (const name of ['license-table.docx', 'license-table-browser.pdf', 'license-table-word.pdf']) {
    const doc = await docread.read(fs.readFileSync(path.join(__dirname, 'fixtures', name)), '', name);
    assert.ok(doc.text.length > 200, name);
    const { fields } = heuristicExtract(doc.text);
    for (const [k, v] of Object.entries(want)) assert.equal(fields[k], v, `${name}: ${k}`);
  }
  const pages = await docread.pageImages(fs.readFileSync(path.join(__dirname, 'fixtures', 'license-table-browser.pdf')), 1);
  assert.equal(pages.length, 1); assert.equal(pages[0].subarray(0, 2).toString('hex'), 'ffd8', 'a page drawn as a JPEG');
});

// ---- Every file type people send ----
const zlib = require('zlib');
const fixture = (name) => fs.readFileSync(path.join(__dirname, 'fixtures', name));
const SARAH = { holder_name: 'Sarah Jenkins, RN', doc_number: 'RN-748291', issued_on: '2025-01-15', expires_on: '2027-12-31', state: 'CA', doc_type: 'professional_license' };
function zipOf(files) { // [{ name, data, flags }] -> a .zip
  const locals = [], centrals = []; let offset = 0;
  for (const { name, data, flags = 0x800 } of files) {
    const nb = Buffer.from(name), comp = zlib.deflateRawSync(data), crc = zlib.crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(flags, 6); lh.writeUInt16LE(8, 8);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(flags, 8); ch.writeUInt16LE(8, 10);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(offset, 42);
    locals.push(lh, nb, comp); centrals.push(ch, nb); offset += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(centrals), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(cd.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, cd, end]);
}
const assertSarah = (text, label) => { const { fields } = heuristicExtract(text); for (const [k, v] of Object.entries(SARAH)) assert.equal(fields[k], v, `${label}: ${k}`); };

test('old Word .doc, RTF and OpenDocument files are read like .docx', async () => {
  for (const name of ['license-table.doc', 'license-table.rtf', 'license-table.odt']) {
    const doc = await docread.read(fixture(name), '', name);
    assert.equal(doc.kind, 'word', name);
    assertSarah(doc.text, name);
  }
  assert.equal(docread.rtfText("{\\rtf1{\\fonttbl{\\f0 Arial;}}\\pard Name:\\tab Ana \\'e9\\u8211?x\\par}"), 'Name:\tAna é–x');
});

test('photos and scans become upright pictures: sideways phone photos, TIFF faxes', async () => {
  const sharp = require('sharp');
  const [page] = await docread.pageImages(fixture('license-table-browser.pdf'), 1);
  const sideways = await sharp(page).rotate(90).withMetadata({ orientation: 8 }).jpeg().toBuffer();
  const fax = await sharp(page).greyscale().tiff().toBuffer();
  for (const [name, buf] of [['phone.jpg', sideways], ['fax.tiff', fax], ['shot.png', await sharp(page).png().toBuffer()], ['web.webp', await sharp(page).webp().toBuffer()]]) {
    const doc = await docread.read(buf, '', name);
    assert.equal(doc.kind, 'image', name);
    const meta = await sharp(doc.images[0].data).metadata();
    assert.equal(meta.format, 'jpeg', name);
    assert.ok(meta.height > meta.width, `${name} is upright`);
    assert.ok(Math.max(meta.width, meta.height) <= 2000, `${name} is small enough for every AI`);
  }
  const broken = await docread.read(Buffer.from('not a picture'), 'image/heic', 'photo.HEIC');
  assert.equal(broken.kind, 'unsupported'); assert.match(broken.note, /could not be opened/);
});

test('every kind of file is read: pictures in Office files, Excel, PowerPoint, SVG, odd names; programs are refused', async () => {
  const sharp = require('sharp');
  const scan = await sharp({ create: { width: 400, height: 300, channels: 3, noise: { type: 'gaussian', mean: 128, sigma: 40 } } }).png().toBuffer();
  const odt = await docread.read(zipOf([{ name: 'content.xml', data: Buffer.from('<office:document-content><text:p>BLS Provider card</text:p></office:document-content>') }, { name: 'Pictures/scan.png', data: scan }, { name: 'Pictures/icon.png', data: await sharp({ create: { width: 8, height: 8, channels: 3, background: '#000' } }).png().toBuffer() }]), '', 'card.odt');
  assert.equal(odt.kind, 'word'); assert.match(odt.text, /BLS Provider card/);
  assert.equal(odt.images.length, 1, 'the scan is kept, the tiny icon is not'); assert.equal(odt.images[0].mediaType, 'image/jpeg');

  const xlsx = await docread.read(fixture('roster.xlsx'), '', 'roster.xlsx');
  assert.equal(xlsx.kind, 'word'); assert.match(xlsx.text, /Ana Ruiz, RN/); assert.match(xlsx.text, /Hire Date/);
  const pptx = await docread.read(zipOf([{ name: 'ppt/slides/slide2.xml', data: Buffer.from('<p:sld><a:p><a:r><a:t>Expires: 2027-06-30</a:t></a:r></a:p></p:sld>') }, { name: 'ppt/slides/slide1.xml', data: Buffer.from('<p:sld><a:p><a:r><a:t>Registered </a:t></a:r><a:r><a:t>Nurse License</a:t></a:r></a:p></p:sld>') }]), '', 'license.pptx');
  assert.equal(pptx.kind, 'word'); assert.match(pptx.text, /^Registered Nurse License\n+Expires: 2027-06-30$/, 'slides in order, words joined');

  const svg = await docread.read(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="200"><rect width="300" height="200" fill="#fff"/><text x="10" y="40">ACLS Provider</text></svg>'), 'image/svg+xml', 'card.svg');
  assert.equal(svg.kind, 'image', 'a picture format the image library opens is read as a picture');
  const renamed = await docread.read(Buffer.from('BLS Provider card\nName: Priya Sharma\nExpires: 2027-03-31'), 'application/octet-stream', 'card.dat');
  assert.equal(renamed.kind, 'text'); assert.match(renamed.text, /Priya Sharma/);
  const notPdf = await docread.read(Buffer.from('BLS Provider card for Priya Sharma, saved with the wrong name'), 'application/pdf', 'card.pdf');
  assert.equal(notPdf.kind, 'text'); assert.match(notPdf.note, /is named \.pdf but is not a PDF/);

  // A PDF locked with a password: nobody can read it without the password, so a person is told why.
  const hex = (n) => `<${'ab'.repeat(n)}>`, objs = ['<< /Type /Catalog /Pages 2 0 R >>', '<< /Type /Pages /Kids [3 0 R] /Count 1 >>', '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>', `<< /Filter /Standard /V 1 /R 2 /O ${hex(32)} /U ${hex(32)} /P -4 >>`];
  let pdf = '%PDF-1.4\n'; const at = [];
  objs.forEach((o, i) => { at.push(pdf.length); pdf += `${i + 1} 0 obj\n${o}\nendobj\n`; });
  pdf += `xref\n0 5\n0000000000 65535 f \n${at.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size 5 /Root 1 0 R /Encrypt 4 0 R /ID [${hex(16)}${hex(16)}] >>\nstartxref\n${pdf.length}\n%%EOF`;
  const locked = await docread.read(Buffer.from(pdf, 'latin1'), 'application/pdf', 'locked.pdf');
  assert.equal(locked.kind, 'unsupported'); assert.match(locked.note, /locked with a password/);

  const nothing = await docread.read(Buffer.alloc(300, 3), 'application/octet-stream', 'scan.xyz');
  assert.equal(nothing.kind, 'unsupported'); assert.match(nothing.note, /a person needs to download it and check it/);
  for (const [name, data] of [['setup.exe', Buffer.from('MZ program')], ['tool', Buffer.from([0x7f, 0x45, 0x4c, 0x46, 1, 2])], ['run.bat', Buffer.from('echo hi')]]) {
    const r = await docread.read(data, '', name);
    assert.equal(r.kind, 'unsupported', name); assert.equal(r.program, true, name);
  }
});

test('Apple Pages files are read from the preview inside them', async () => {
  const withPdf = await docread.read(zipOf([{ name: 'Index/Document.iwa', data: Buffer.from('x') }, { name: 'QuickLook/Preview.pdf', data: fixture('license-table-browser.pdf') }]), '', 'license.pages');
  assert.equal(withPdf.kind, 'pdf'); assert.match(withPdf.note, /preview/); assertSarah(withPdf.text, 'pages');
  const [page] = await docread.pageImages(fixture('license-table-browser.pdf'), 1);
  assert.equal((await docread.read(zipOf([{ name: 'preview.jpg', data: page }]), '', 'new.pages')).kind, 'image');
  assert.equal((await docread.read(zipOf([{ name: 'Index/Document.iwa', data: Buffer.from('x') }]), '', 'bare.pages')).kind, 'unsupported');
});

test('a zip folder is opened into its documents, leaving out clutter, locked and oversized files', async () => {
  const box = await docread.unpack(zipOf([
    { name: 'license/sarah.pdf', data: fixture('license-table-browser.pdf') }, { name: 'sarah.docx', data: fixture('license-table.docx') },
    { name: '__MACOSX/license/._sarah.pdf', data: Buffer.from('mac') }, { name: 'Thumbs.db', data: Buffer.from('win') },
    { name: 'locked.pdf', data: Buffer.from('secret'), flags: 0x801 }, { name: 'signature.p7s', data: Buffer.from('sig') },
  ]), 'application/zip', 'docs.zip');
  assert.equal(box.from, 'zip');
  assert.deepEqual(box.files.map((f) => [f.name, f.mime]), [['sarah.pdf', 'application/pdf'], ['sarah.docx', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document']]);
  assert.deepEqual(box.skipped, ['signature.p7s']);
  assert.equal(await docread.unpack(fixture('license-table.docx'), '', 'license-table.docx'), null, 'a .docx is a zip inside, but it is one document');
  await assert.rejects(docread.unpack(Buffer.from('PK\u0003\u0004 broken'), '', 'broken.zip'), /could not be opened/);
  const bomb = zipOf([{ name: 'huge.txt', data: Buffer.alloc(20 * 1024 * 1024, 32) }]);
  assert.deepEqual((await docread.unpack(bomb, '', 'bomb.zip')).files, [], 'a file that unpacks past the limit is left out');
});

test('emails: attachments are the documents; logos and invites are left out; a plain email is its own text', async () => {
  const pdf = fixture('license-table-browser.pdf');
  const eml = ['From: Sarah <s@example.test>', `Subject: =?UTF-8?B?${Buffer.from('My RN license – Sarah').toString('base64')}?=`, 'Content-Type: multipart/mixed; boundary="b1"', '',
    '--b1', 'Content-Type: multipart/related; boundary="b2"', '', '--b2', 'Content-Type: text/plain; charset=utf-8', 'Content-Transfer-Encoding: quoted-printable', '', 'Attached =E2=80=93 Sarah', '',
    '--b2', 'Content-Type: image/png', 'Content-ID: <logo>', 'Content-Disposition: inline; filename="logo.png"', 'Content-Transfer-Encoding: base64', '', Buffer.alloc(900, 1).toString('base64'), '--b2--',
    '--b1', 'Content-Type: application/pdf; name="Sarah License.pdf"', "Content-Disposition: attachment; filename*=UTF-8''Sarah%20License.pdf", 'Content-Transfer-Encoding: base64', '', pdf.toString('base64').replace(/.{76}/g, '$&\r\n'),
    '--b1', 'Content-Type: text/calendar', 'Content-Disposition: attachment; filename="invite.ics"', '', 'BEGIN:VCALENDAR', '--b1--', ''].join('\r\n');
  const box = await docread.unpack(Buffer.from(eml, 'latin1'), 'message/rfc822', 'license.eml');
  assert.deepEqual(box.files.map((f) => f.name), ['Sarah License.pdf']);
  assert.ok(box.files[0].data.equals(pdf), 'the attachment arrives byte for byte');
  assert.deepEqual(box.skipped.sort(), ['invite.ics', 'logo.png']);

  const plain = await docread.unpack(Buffer.from('Subject: Details for Sarah\r\nContent-Type: text/plain\r\n\r\nName: Sarah Jenkins, RN\r\nLicense Number: RN-748291\r\n'), '', 'note.eml');
  assert.equal(plain.files[0].name, 'Details for Sarah.txt');
  assert.equal(heuristicExtract((await docread.read(plain.files[0].data, 'text/plain', plain.files[0].name)).text).fields.holder_name, 'Sarah Jenkins, RN');

  const msg = await docread.unpack(fixture('license-email.msg'), '', 'license-email.msg');
  assert.deepEqual(msg.files.map((f) => f.name), ['Sarah_Jenkins_RN_License.pdf']);
  assertSarah((await docread.read(msg.files[0].data, msg.files[0].mime, msg.files[0].name)).text, 'msg attachment');
});

test('the review screen preview: the first page as a picture, or the text that was read', async () => {
  assert.equal(docread.previewKind('application/pdf', 'a.pdf'), 'image');
  assert.equal(docread.previewKind('', 'scan.TIFF'), 'image');
  assert.equal(docread.previewKind('', 'letter.rtf'), 'text');
  assert.equal(docread.previewKind('application/zip', 'x.zip'), null);
  const page = await docread.preview(fixture('license-table-word.pdf'), 'application/pdf', 'l.pdf');
  assert.equal(page.type, 'image'); assert.equal(page.data.subarray(0, 2).toString('hex'), 'ffd8');
  const text = await docread.preview(fixture('license-table.odt'), '', 'l.odt');
  assert.equal(text.type, 'text'); assert.match(text.text, /Name on document\tSarah Jenkins, RN/);
});

test('BMP pictures open: full colour and palette kinds, stored either way up', async () => {
  const sharp = require('sharp');
  // A 48 x 32 picture of six 16 x 16 blocks: top row red, green, blue; bottom row white, black, white.
  const blocks = [[[255, 0, 0], [0, 255, 0], [0, 0, 255]], [[255, 255, 255], [0, 0, 0], [255, 255, 255]]], W = 48, H = 32;
  const colorAt = (x, y) => blocks[y >> 4][x >> 4];
  const bmp = (bits, topDown = false) => {
    const palette = bits === 8 ? [[255, 0, 0], [0, 255, 0], [0, 0, 255], [255, 255, 255], [0, 0, 0]] : [];
    const stride = Math.ceil((W * bits) / 32) * 4, start = 54 + palette.length * 4, b = Buffer.alloc(start + stride * H);
    b.write('BM', 0, 'latin1'); b.writeUInt32LE(b.length, 2); b.writeUInt32LE(start, 10); b.writeUInt32LE(40, 14);
    b.writeInt32LE(W, 18); b.writeInt32LE(topDown ? -H : H, 22); b.writeUInt16LE(1, 26); b.writeUInt16LE(bits, 28); b.writeUInt32LE(palette.length, 46);
    palette.forEach(([r, g, bl], i) => { b[54 + i * 4] = bl; b[55 + i * 4] = g; b[56 + i * 4] = r; });
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const [r, g, bl] = colorAt(x, y), at = start + stride * (topDown ? y : H - 1 - y);
      if (bits === 8) b[at + x] = palette.findIndex((p) => p[0] === r && p[1] === g && p[2] === bl);
      else { const o = at + x * (bits / 8); b[o] = bl; b[o + 1] = g; b[o + 2] = r; }
    }
    return b;
  };
  for (const [bits, topDown] of [[24, false], [24, true], [32, false], [8, false]]) {
    const r = await docread.read(bmp(bits, topDown), 'image/bmp', 'scan.bmp');
    assert.equal(r.kind, 'image', `${bits}-bit`);
    const { data, info } = await sharp(r.images[0].data).raw().toBuffer({ resolveWithObject: true });
    assert.deepEqual([info.width, info.height], [W, H]);
    const near = (x, y, want) => assert.ok(want.every((v, i) => Math.abs(data[((y * 16 + 8) * W + x * 16 + 8) * info.channels + i] - v) < 60), `${bits}-bit${topDown ? ' top-down' : ''} pixel ${x},${y}`);
    near(0, 0, [255, 0, 0]); near(2, 0, [0, 0, 255]); near(1, 1, [0, 0, 0]);
  }
  const compressed = bmp(24); compressed.writeUInt32LE(1, 30);
  assert.equal((await docread.read(compressed, 'image/bmp', 'rle.bmp')).kind, 'unsupported', 'a compressed BMP is refused with a message, not misread');
});

test('names: the same person, a possible match for a person to check, or a different person', () => {
  const { nameMatch } = require('../server/lib/util');
  const cases = {
    same: ['Alex Patel', 'ALEX PATEL', 'Alex J. Patel', 'Patel, Alex', 'Patel, Alex J.', 'Alex Patel, RN', 'Dr. Alex Patel', 'Alëx Patel'],
    possible: ['Alex', 'Patel', 'A. Patel', 'Alexander Patel', 'Al Patel', 'Alex Patel-Shah', 'Patel Alex'],
    different: ['Jordan Patel', 'Alex Smith', 'Jordan Example', ''],
  };
  for (const [want, names] of Object.entries(cases)) for (const n of names) assert.equal(nameMatch(n, 'Alex Patel'), want, JSON.stringify(n));
  assert.equal(nameMatch('Robert Lee', 'Bob Lee'), 'possible', 'a common short form');
  assert.equal(nameMatch('Jenkins, Sarah', 'Sarah Jenkins, RN'), 'same', 'surname first, credential on the record');
  assert.equal(nameMatch('Jordan Example', 'Alex Example'), 'different', 'same surname, different first name');
  assert.equal(nameMatch('Alex', 'ALEX'), 'same', 'one name read the same way twice');
});
