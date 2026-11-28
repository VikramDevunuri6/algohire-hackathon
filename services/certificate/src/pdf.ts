import PDFDocument from 'pdfkit';
import QRCode from 'qrcode';

export interface CertificateContent {
  number: string;
  holderName: string;
  courseTitle: string;
  issuedAt: Date;
  ruleVersion: number;
  replacesNumber?: string | null;
}

/**
 * Renders the certificate PDF. Deterministic for the same input (creation date pinned to the
 * issue date, fixed document ID), so a worker that re-runs after a crash uploads identical bytes
 * to the same object key.
 */
export async function renderCertificatePdf(c: CertificateContent, verifyBaseUrl: string): Promise<Buffer> {
  const verifyUrl = `${verifyBaseUrl.replace(/\/$/, '')}/verify/${encodeURIComponent(c.number)}`;
  const qr = await QRCode.toBuffer(verifyUrl, { errorCorrectionLevel: 'M', margin: 1, width: 180 });
  const doc = new PDFDocument({
    size: 'A4',
    layout: 'landscape',
    margin: 50,
    info: { Title: `SkillPass certificate ${c.number}`, Author: 'Navodaya Skills Mission', CreationDate: c.issuedAt, ModDate: c.issuedAt },
  });
  // pdfkit derives the trailer /ID from the creation date; pin it explicitly as well.
  (doc as unknown as { _id?: Buffer })._id = Buffer.from(c.number.padEnd(16, '0').slice(0, 16));
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  doc.fontSize(14).fillColor('#555').text('Navodaya Skills Mission', { align: 'center' });
  doc.moveDown(0.5).fontSize(30).fillColor('#000').text('Certificate of Completion', { align: 'center' });
  doc.moveDown(1).fontSize(14).text('This certifies that', { align: 'center' });
  doc.moveDown(0.4).fontSize(26).text(c.holderName, { align: 'center' });
  doc.moveDown(0.4).fontSize(14).text('has successfully completed the course', { align: 'center' });
  doc.moveDown(0.4).fontSize(20).text(c.courseTitle, { align: 'center' });
  doc.moveDown(1.2).fontSize(11).fillColor('#333');
  doc.text(`Certificate number: ${c.number}`, { align: 'center' });
  doc.text(`Issued: ${c.issuedAt.toISOString().slice(0, 10)}   ·   Qualifying rules version ${c.ruleVersion}`, { align: 'center' });
  if (c.replacesNumber) doc.text(`Replaces certificate ${c.replacesNumber}`, { align: 'center' });
  doc.image(qr, doc.page.width - 230, doc.page.height - 230, { width: 150 });
  doc.fontSize(9).text(`Verify: ${verifyUrl}`, 50, doc.page.height - 70);
  doc.end();
  return done;
}
