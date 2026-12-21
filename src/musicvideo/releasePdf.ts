/**
 * The release form as a PDF (pdf-lib, standard fonts only: nothing to download or license).
 *
 * The same frozen terms give the same document: unsigned (to read and download before signing) or
 * signed (their drawn signature, printed name and date on the form, then a signing record page with
 * every step, its time and address, and the fingerprints that tie the document to what was sent).
 */
import { PDFDocument, rgb, StandardFonts, type PDFFont, type PDFImage, type PDFPage } from 'pdf-lib';

export interface ReleaseClause {
  heading: string;
  body: string;
}

export interface ReleaseTerms {
  title: string;
  appName: string;
  producer: string;
  person: string;
  role: string;
  project: string;
  artist: string;
  issuedAt: string;
  clauses: ReleaseClause[];
}

export interface ReleaseEvent {
  event: 'SENT' | 'EMAILED' | 'OPENED' | 'DOWNLOADED' | 'SIGNED';
  at: string;
  ip?: string | null | undefined;
  to?: string | undefined;
}

export interface ReleaseSigning {
  name: string;
  signature: Uint8Array;
  at: Date;
  zone: string | null;
  local: string | null;
  ip: string | null;
  agent: string | null;
  email: string;
  events: ReleaseEvent[];
}

const A4: [number, number] = [595.28, 841.89];
const MARGIN = 64;
const INK = rgb(0.11, 0.11, 0.13);
const SOFT = rgb(0.38, 0.38, 0.42);
const GOLD = rgb(0.69, 0.55, 0.27);
const LINE = rgb(0.82, 0.8, 0.76);

/** WinAnsi only (the standard fonts): anything else becomes its closest plain form. */
const WIN_ANSI_EXTRA = new Set('€‚ƒ„…†‡ˆ‰Š‹ŒŽ‘’“”•–—˜™š›œžŸ');
export function plain(text: string): string {
  return text
    .replace(/₦/g, 'NGN ')
    .replace(/[\u2010-\u2012]/g, '-')
    .replace(/\u00a0/g, ' ')
    .replace(/\r\n?/g, '\n')
    .split('')
    .map((char) => (char === '\n' || (char.charCodeAt(0) >= 32 && char.charCodeAt(0) <= 255) || WIN_ANSI_EXTRA.has(char) ? char : '?'))
    .join('');
}

function wrap(text: string, font: PDFFont, size: number, width: number): string[] {
  const lines: string[] = [];
  for (const paragraph of plain(text).split('\n')) {
    let line = '';
    for (const word of paragraph.split(/\s+/).filter(Boolean)) {
      const next = line ? `${line} ${word}` : word;
      if (font.widthOfTextAtSize(next, size) <= width) line = next;
      else {
        if (line) lines.push(line);
        line = word;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function utcStamp(date: Date): string {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  const pad = (value: number): string => String(value).padStart(2, '0');
  return `${date.getUTCDate()} ${months[date.getUTCMonth()]} ${date.getUTCFullYear()}, ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())} UTC`;
}

export async function buildReleasePdf(input: { id: string; terms: ReleaseTerms; termsHash: string; signing?: ReleaseSigning | undefined }): Promise<Uint8Array> {
  const { terms, signing } = input;
  const doc = await PDFDocument.create();
  doc.setTitle(plain(`${terms.title}: ${terms.person} - ${terms.project}`));
  doc.setAuthor(plain(terms.producer));
  doc.setCreator(plain(terms.appName));
  doc.setProducer(plain(terms.appName));
  doc.setCreationDate(new Date(terms.issuedAt));
  if (signing) doc.setModificationDate(signing.at);

  const serif = await doc.embedFont(StandardFonts.TimesRoman);
  const serifBold = await doc.embedFont(StandardFonts.TimesRomanBold);
  const serifItalic = await doc.embedFont(StandardFonts.TimesRomanItalic);
  const sans = await doc.embedFont(StandardFonts.Helvetica);
  const sansBold = await doc.embedFont(StandardFonts.HelveticaBold);
  const signatureImage: PDFImage | null = signing ? await doc.embedPng(signing.signature) : null;
  const documentId = input.id.slice(0, 8).toUpperCase();
  const width = A4[0] - MARGIN * 2;

  let page: PDFPage = doc.addPage(A4);
  let y = A4[1] - MARGIN;

  const frame = (target: PDFPage): void => {
    // A thin gold rule framing the page: quiet and formal.
    target.drawRectangle({ x: 28, y: 28, width: A4[0] - 56, height: A4[1] - 56, borderColor: GOLD, borderWidth: 0.6 });
    target.drawRectangle({ x: 32, y: 32, width: A4[0] - 64, height: A4[1] - 64, borderColor: LINE, borderWidth: 0.4 });
  };
  frame(page);
  const newPage = (): void => {
    page = doc.addPage(A4);
    frame(page);
    y = A4[1] - MARGIN;
  };
  const need = (height: number): void => {
    if (y - height < MARGIN + 30) newPage();
  };
  const text = (value: string, options: { font?: PDFFont; size?: number; color?: ReturnType<typeof rgb>; gap?: number; indent?: number } = {}): void => {
    const font = options.font ?? serif;
    const size = options.size ?? 11;
    const lead = size * 1.42;
    for (const line of wrap(value, font, size, width - (options.indent ?? 0))) {
      need(lead);
      page.drawText(line, { x: MARGIN + (options.indent ?? 0), y: y - size, size, font, color: options.color ?? INK });
      y -= lead;
    }
    y -= options.gap ?? 0;
  };
  const centered = (value: string, font: PDFFont, size: number, color = INK): void => {
    for (const line of wrap(value, font, size, width)) {
      page.drawText(line, { x: (A4[0] - font.widthOfTextAtSize(line, size)) / 2, y: y - size, size, font, color });
      y -= size * 1.35;
    }
    y -= size * 0.15;
  };
  const rule = (color = GOLD, thickness = 0.8, inset = 0): void => {
    page.drawLine({ start: { x: MARGIN + inset, y }, end: { x: A4[0] - MARGIN - inset, y }, thickness, color });
    y -= 14;
  };

  // Heading.
  centered(terms.appName.toUpperCase(), sansBold, 8.5, GOLD);
  y -= 4;
  centered(terms.title, serifBold, 22);
  centered(`“${terms.project}”${terms.artist ? ` by ${terms.artist}` : ''}`, serifItalic, 13, SOFT);
  y -= 2;
  rule(GOLD, 0.8, 120);
  y -= 2;

  // Parties.
  const field = (label: string, value: string): void => {
    const lines = wrap(value, serif, 11, width - 120);
    need(lines.length * 14 + 4);
    page.drawText(plain(label.toUpperCase()), { x: MARGIN, y: y - 8, size: 7.5, font: sansBold, color: SOFT });
    lines.forEach((line, index) => page.drawText(line, { x: MARGIN + 120, y: y - 10 - index * 14, size: 11, font: serif, color: INK }));
    y -= Math.max(18, lines.length * 14 + 4);
  };
  field('Performer', terms.person);
  field('Appears as', terms.role);
  field('Producer', terms.producer);
  field('Music video', `${terms.project}${terms.artist ? ` (${terms.artist})` : ''}`);
  field('Issued', utcStamp(new Date(terms.issuedAt)));
  field('Document', `${documentId}`);
  y -= 6;
  rule(LINE, 0.5);

  // Clauses.
  terms.clauses.forEach((clause, index) => {
    need(40);
    text(`${index + 1}.  ${clause.heading}`, { font: serifBold, size: 12, gap: 2 });
    text(clause.body, { size: 11, gap: 10, indent: 16 });
  });

  // Signature block.
  need(150);
  y -= 6;
  rule(LINE, 0.5);
  text('Signed by the performer', { font: serifBold, size: 12, gap: 8 });
  const boxTop = y;
  const half = (width - 24) / 2;
  if (signatureImage) {
    const scale = Math.min(half / signatureImage.width, 58 / signatureImage.height);
    page.drawImage(signatureImage, { x: MARGIN, y: boxTop - 62, width: signatureImage.width * scale, height: signatureImage.height * scale });
  }
  page.drawLine({ start: { x: MARGIN, y: boxTop - 66 }, end: { x: MARGIN + half, y: boxTop - 66 }, thickness: 0.7, color: INK });
  page.drawText('Signature', { x: MARGIN, y: boxTop - 78, size: 8, font: sans, color: SOFT });
  const right = MARGIN + half + 24;
  if (signing) page.drawText(plain(signing.name), { x: right, y: boxTop - 60, size: 13, font: serif, color: INK });
  page.drawLine({ start: { x: right, y: boxTop - 66 }, end: { x: right + half, y: boxTop - 66 }, thickness: 0.7, color: INK });
  page.drawText('Printed name', { x: right, y: boxTop - 78, size: 8, font: sans, color: SOFT });
  if (signing) page.drawText(plain(utcStamp(signing.at)), { x: right, y: boxTop - 108, size: 11, font: serif, color: INK });
  page.drawLine({ start: { x: right, y: boxTop - 114 }, end: { x: right + half, y: boxTop - 114 }, thickness: 0.7, color: INK });
  page.drawText('Date and time', { x: right, y: boxTop - 126, size: 8, font: sans, color: SOFT });
  y = boxTop - 140;
  if (!signing) text(`To sign, open the link you were sent: your signature, name, date and time are added to this document and a copy is kept for you and for ${terms.producer}.`, { font: serifItalic, size: 9.5, color: SOFT });

  // The signing record: what happened, when and from where.
  if (signing) {
    newPage();
    centered('SIGNING RECORD', sansBold, 9, GOLD);
    centered(terms.title, serifBold, 16);
    rule(GOLD, 0.8, 140);
    field('Document', documentId);
    field('Signed by', signing.name);
    if (signing.email) field('Email', signing.email);
    field('Signed at', utcStamp(signing.at));
    if (signing.local) field('Their local time', `${signing.local}${signing.zone ? ` (${signing.zone})` : ''}`);
    if (signing.ip) field('IP address', signing.ip);
    if (signing.agent) {
      need(30);
      page.drawText('DEVICE', { x: MARGIN, y: y - 8, size: 7.5, font: sansBold, color: SOFT });
      const lines = wrap(signing.agent.slice(0, 300), sans, 8.5, width - 120);
      lines.forEach((line, index) => page.drawText(line, { x: MARGIN + 120, y: y - 9 - index * 11, size: 8.5, font: sans, color: INK }));
      y -= Math.max(18, lines.length * 11 + 8);
    }
    y -= 8;
    text('History', { font: serifBold, size: 12, gap: 4 });
    const labels: Record<ReleaseEvent['event'], string> = { SENT: 'Link created', EMAILED: 'Emailed', OPENED: 'Opened', DOWNLOADED: 'PDF downloaded', SIGNED: 'Signed' };
    for (const event of signing.events) {
      need(16);
      page.drawText(plain(utcStamp(new Date(event.at))), { x: MARGIN, y: y - 10, size: 9.5, font: serif, color: SOFT });
      page.drawText(plain(`${labels[event.event]}${event.to ? ` to ${event.to}` : ''}${event.ip ? ` · ${event.ip}` : ''}`), { x: MARGIN + 190, y: y - 10, size: 9.5, font: serif, color: INK });
      y -= 16;
    }
    y -= 10;
    text('Fingerprint of the terms (SHA-256)', { font: sansBold, size: 7.5, color: SOFT });
    text(input.termsHash, { font: sans, size: 8.5, gap: 6 });
    text(`The terms above are exactly the ones sent on ${utcStamp(new Date(terms.issuedAt))}. The signed file's own fingerprint is kept by ${terms.appName} with this record, so any later change to it can be detected.`, { font: serifItalic, size: 9.5, color: SOFT });
  }

  // Footer on every page.
  const pages = doc.getPages();
  pages.forEach((target, index) => {
    const footer = plain(`${terms.title} · Document ${documentId} · Page ${index + 1} of ${pages.length}`);
    target.drawText(footer, { x: (A4[0] - sans.widthOfTextAtSize(footer, 7.5)) / 2, y: 42, size: 7.5, font: sans, color: SOFT });
  });
  return doc.save();
}
