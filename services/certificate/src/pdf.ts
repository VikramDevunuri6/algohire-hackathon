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
    margin: 0, // everything is positioned absolutely; a margin would push the footer onto a 2nd page
    info: { Title: `SkillPass certificate ${c.number}`, Author: 'Navodaya Skills Mission', CreationDate: c.issuedAt, ModDate: c.issuedAt },
  });
  // pdfkit derives the trailer /ID from the creation date; pin it explicitly as well.
  (doc as unknown as { _id?: Buffer })._id = Buffer.from(c.number.padEnd(16, '0').slice(0, 16));
  const chunks: Buffer[] = [];
  doc.on('data', (b: Buffer) => chunks.push(b));
  const done = new Promise<Buffer>((resolve) => doc.on('end', () => resolve(Buffer.concat(chunks))));

  const W = doc.page.width;
  const H = doc.page.height;
  const navy = '#1d3557';
  const gold = '#b08d3c';
  // Frame: outer navy border, inner gold border.
  doc.lineWidth(6).strokeColor(navy).rect(18, 18, W - 36, H - 36).stroke();
  doc.lineWidth(1.5).strokeColor(gold).rect(30, 30, W - 60, H - 60).stroke();
  // Header band.
  doc.rect(30, 30, W - 60, 64).fill(navy);
  doc.fillColor('#ffffff').fontSize(20).font('Helvetica-Bold').text('NAVODAYA SKILLS MISSION', 30, 50, { width: W - 60, align: 'center', characterSpacing: 2 });
  doc.fillColor('#cfd8e6').fontSize(10).font('Helvetica').text('Government Skills Certification Programme', 30, 74, { width: W - 60, align: 'center' });

  doc.fillColor(navy).font('Helvetica-Bold').fontSize(30).text('Certificate of Completion', 60, 125, { width: W - 120, align: 'center' });
  doc.moveTo(W / 2 - 90, 168).lineTo(W / 2 + 90, 168).lineWidth(1).strokeColor(gold).stroke();
  doc.fillColor('#444').font('Helvetica').fontSize(13).text('This is to certify that', 60, 185, { width: W - 120, align: 'center' });
  doc.fillColor('#111').font('Helvetica-Bold').fontSize(28).text(c.holderName, 60, 207, { width: W - 120, align: 'center' });
  doc.fillColor('#444').font('Helvetica').fontSize(13).text('has successfully completed the course', 60, 250, { width: W - 120, align: 'center' });
  doc.fillColor(navy).font('Helvetica-Bold').fontSize(20).text(c.courseTitle, 60, 272, { width: W - 120, align: 'center' });

  // Details block (left) and QR (right).
  const top = H - 210;
  const label = (t: string, y: number) => doc.fillColor('#6b7280').font('Helvetica').fontSize(9).text(t.toUpperCase(), 70, y, { characterSpacing: 0.8 });
  const value = (t: string, y: number, mono = false) => doc.fillColor('#111').font(mono ? 'Courier-Bold' : 'Helvetica-Bold').fontSize(mono ? 14 : 12).text(t, 70, y);
  label('Certificate number', top);
  value(c.number, top + 12, true);
  label('Date of issue', top + 40);
  value(c.issuedAt.toISOString().slice(0, 10), top + 52);
  label('Qualifying rules', top + 80);
  value(`Version ${c.ruleVersion}`, top + 92);
  if (c.replacesNumber) {
    label('Replaces certificate', top + 120);
    value(c.replacesNumber, top + 132, true);
  }
  // Signature line (centre).
  doc.moveTo(W / 2 - 100, top + 95).lineTo(W / 2 + 100, top + 95).lineWidth(0.8).strokeColor('#9ca3af').stroke();
  doc.fillColor('#374151').font('Helvetica').fontSize(10).text('State Programme Office', W / 2 - 100, top + 100, { width: 200, align: 'center' });
  doc.fillColor('#9ca3af').fontSize(8).text('Digitally issued: no signature required', W / 2 - 100, top + 114, { width: 200, align: 'center' });
  // QR with caption.
  doc.image(qr, W - 200, top - 8, { width: 120 });
  doc.fillColor('#6b7280').font('Helvetica').fontSize(8).text('Scan to verify', W - 200, top + 115, { width: 120, align: 'center' });
  doc.fillColor('#9ca3af').fontSize(8).text(`Verify online: ${verifyUrl}`, 40, H - 52, { width: W - 80, align: 'center' });
  doc.end();
  return done;
}
