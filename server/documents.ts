import mammoth from 'mammoth';
import PDFDocument from 'pdfkit';
import {
  BorderStyle,
  Document,
  HeadingLevel,
  Packer,
  Paragraph,
  TextRun,
} from 'docx';
import {
  isBulletLine,
  isSectionHeading,
  isSubheadingLine,
  normalizeResumeText,
} from '../src/lib/resumeFormat.ts';

export async function extractTextFromDocxBase64(base64: string): Promise<string> {
  const buffer = Buffer.from(base64, 'base64');
  if (buffer.length === 0) {
    throw new Error('Uploaded DOCX file appears to be empty.');
  }
  const result = await mammoth.extractRawText({ buffer });
  const text = (result.value || '').replace(/\r\n/g, '\n').trim();
  if (!text) {
    throw new Error('Could not extract readable text from this Word document.');
  }
  return text;
}

type ResumeBlock =
  | { kind: 'name'; text: string }
  | { kind: 'contact'; text: string }
  | { kind: 'section'; text: string }
  | { kind: 'bullet'; text: string }
  | { kind: 'subheading'; text: string }
  | { kind: 'body'; text: string }
  | { kind: 'spacer' };

function parseResumeBlocks(rawText: string, fallbackName: string): ResumeBlock[] {
  const normalized = normalizeResumeText(rawText);
  const lines = normalized.replace(/\r\n/g, '\n').split('\n');
  const blocks: ResumeBlock[] = [];
  let nonEmptySeen = 0;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) {
      if (blocks.length > 0 && blocks[blocks.length - 1].kind !== 'spacer') {
        blocks.push({ kind: 'spacer' });
      }
      continue;
    }

    nonEmptySeen++;
    if (nonEmptySeen === 1 && line.length <= 64 && !isBulletLine(line)) {
      blocks.push({ kind: 'name', text: line.replace(/^#+\s*/, '') });
      continue;
    }
    if (
      nonEmptySeen === 2 &&
      !isSectionHeading(line) &&
      (line.includes('@') || line.includes('|') || line.toLowerCase().includes('linkedin'))
    ) {
      blocks.push({ kind: 'contact', text: line });
      continue;
    }
    if (isSectionHeading(line)) {
      blocks.push({ kind: 'section', text: line.replace(/^#+\s*/, '').replace(/:$/, '') });
      continue;
    }
    if (isBulletLine(line)) {
      blocks.push({ kind: 'bullet', text: line.replace(/^[•·▪◦●\-*–]\s+/, '') });
      continue;
    }
    if (isSubheadingLine(line)) {
      blocks.push({ kind: 'subheading', text: line });
      continue;
    }
    // Treat concise standalone role titles right before a bullet or after a company/date line as subheadings
    const prevKind = blocks.length > 0 ? blocks[blocks.length - 1].kind : null;
    if (
      line.length <= 72 &&
      !/[.!?]$/.test(line) &&
      (prevKind === 'subheading' || prevKind === 'bullet')
    ) {
      blocks.push({ kind: 'subheading', text: line });
      continue;
    }
    blocks.push({ kind: 'body', text: line });
  }

  if (blocks.length === 0 && fallbackName) {
    blocks.push({ kind: 'name', text: fallbackName });
  }

  return blocks;
}

export async function buildResumeDocxBuffer(
  rawText: string,
  candidateName = 'Candidate'
): Promise<Buffer> {
  const blocks = parseResumeBlocks(rawText, candidateName);
  const children: Paragraph[] = [];

  for (const block of blocks) {
    switch (block.kind) {
      case 'name':
        children.push(
          new Paragraph({
            heading: HeadingLevel.TITLE,
            spacing: { after: 60 },
            children: [
              new TextRun({
                text: block.text,
                bold: true,
                size: 32, // 16pt
                font: 'Calibri',
                color: '0F172A',
              }),
            ],
          })
        );
        break;
      case 'contact':
        children.push(
          new Paragraph({
            spacing: { after: 160 },
            children: [
              new TextRun({
                text: block.text,
                size: 19, // 9.5pt
                font: 'Calibri',
                color: '475569',
              }),
            ],
          })
        );
        break;
      case 'section':
        children.push(
          new Paragraph({
            spacing: { before: 180, after: 80 },
            border: {
              bottom: {
                style: BorderStyle.SINGLE,
                size: 6,
                space: 3,
                color: 'CBD5E1',
              },
            },
            children: [
              new TextRun({
                text: block.text.toUpperCase(),
                bold: true,
                size: 21, // 10.5pt
                font: 'Calibri',
                color: '1E3A8A',
              }),
            ],
          })
        );
        break;
      case 'subheading':
        children.push(
          new Paragraph({
            spacing: { before: 110, after: 40 },
            children: [
              new TextRun({
                text: block.text,
                bold: true,
                size: 21,
                font: 'Calibri',
                color: '0F172A',
              }),
            ],
          })
        );
        break;
      case 'bullet':
        children.push(
          new Paragraph({
            bullet: { level: 0 },
            spacing: { after: 45, line: 260 },
            children: [
              new TextRun({
                text: block.text,
                size: 20, // 10pt
                font: 'Calibri',
                color: '1E293B',
              }),
            ],
          })
        );
        break;
      case 'body':
        children.push(
          new Paragraph({
            spacing: { after: 65, line: 265 },
            children: [
              new TextRun({
                text: block.text,
                size: 20,
                font: 'Calibri',
                color: '1E293B',
              }),
            ],
          })
        );
        break;
      case 'spacer':
        break;
    }
  }

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: {
              top: 720, // 0.5in
              right: 780,
              bottom: 720,
              left: 780,
            },
          },
        },
        children,
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

export async function buildResumePdfBuffer(
  rawText: string,
  candidateName = 'Candidate'
): Promise<Buffer> {
  const blocks = parseResumeBlocks(rawText, candidateName);

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 46, bottom: 46, left: 48, right: 48 },
      info: {
        Title: `${candidateName} - Resume`,
        Author: candidateName,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    for (const block of blocks) {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 40) {
        doc.addPage();
      }

      switch (block.kind) {
        case 'name':
          doc
            .font('Helvetica-Bold')
            .fontSize(17)
            .fillColor('#0f172a')
            .text(block.text, { width: contentWidth });
          doc.moveDown(0.15);
          break;
        case 'contact':
          doc
            .font('Helvetica')
            .fontSize(9.5)
            .fillColor('#475569')
            .text(block.text, { width: contentWidth });
          doc.moveDown(0.5);
          break;
        case 'section': {
          doc.moveDown(0.45);
          doc
            .font('Helvetica-Bold')
            .fontSize(10.5)
            .fillColor('#1e3a8a')
            .text(block.text.toUpperCase(), { width: contentWidth });
          const y = doc.y + 1.5;
          doc
            .strokeColor('#cbd5e1')
            .lineWidth(0.75)
            .moveTo(doc.page.margins.left, y)
            .lineTo(doc.page.margins.left + contentWidth, y)
            .stroke();
          doc.moveDown(0.35);
          break;
        }
        case 'subheading':
          doc.moveDown(0.2);
          doc
            .font('Helvetica-Bold')
            .fontSize(10)
            .fillColor('#0f172a')
            .text(block.text, { width: contentWidth });
          doc.moveDown(0.1);
          break;
        case 'bullet': {
          const startX = doc.page.margins.left;
          const bulletY = doc.y;
          doc.font('Helvetica').fontSize(9.5).fillColor('#334155').text('•', startX + 2, bulletY, {
            continued: false,
            width: 10,
          });
          doc.y = bulletY;
          doc
            .font('Helvetica')
            .fontSize(9.5)
            .fillColor('#1e293b')
            .text(block.text, startX + 14, bulletY, {
              width: contentWidth - 14,
              lineGap: 1.5,
            });
          doc.x = startX;
          doc.moveDown(0.15);
          break;
        }
        case 'body':
          doc
            .font('Helvetica')
            .fontSize(9.5)
            .fillColor('#1e293b')
            .text(block.text, { width: contentWidth, lineGap: 1.8 });
          doc.moveDown(0.2);
          break;
        case 'spacer':
          doc.moveDown(0.2);
          break;
      }
    }

    doc.end();
  });
}

export async function buildCoverLetterDocxBuffer(params: {
  body: string;
  candidateName?: string;
  candidateContact?: string;
  subjectLine?: string;
}): Promise<Buffer> {
  const safeName = params.candidateName?.trim() || 'Candidate';
  const safeContact = params.candidateContact?.trim() || '';
  const paragraphs = params.body
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  const children: Paragraph[] = [
    new Paragraph({
      spacing: { after: 60 },
      children: [
        new TextRun({
          text: safeName,
          bold: true,
          size: 30,
          font: 'Calibri',
          color: '0F172A',
        }),
      ],
    }),
  ];

  if (safeContact) {
    children.push(
      new Paragraph({
        spacing: { after: 180 },
        border: {
          bottom: {
            style: BorderStyle.SINGLE,
            size: 6,
            space: 4,
            color: 'CBD5E1',
          },
        },
        children: [
          new TextRun({
            text: safeContact,
            size: 19,
            font: 'Calibri',
            color: '475569',
          }),
        ],
      })
    );
  }

  children.push(
    new Paragraph({
      spacing: { before: 120, after: 180 },
      children: [
        new TextRun({
          text: new Date().toLocaleDateString('en-US', {
            year: 'numeric',
            month: 'long',
            day: 'numeric',
          }),
          size: 20,
          font: 'Calibri',
          color: '475569',
        }),
      ],
    })
  );

  if (params.subjectLine?.trim()) {
    children.push(
      new Paragraph({
        spacing: { after: 160 },
        children: [
          new TextRun({
            text: `Re: ${params.subjectLine.trim()}`,
            bold: true,
            size: 21,
            font: 'Calibri',
            color: '1E3A8A',
          }),
        ],
      })
    );
  }

  for (const para of paragraphs) {
    const lines = para.split('\n');
    children.push(
      new Paragraph({
        spacing: { after: 140, line: 276 },
        children: lines.flatMap((line, idx) =>
          idx === 0
            ? [
                new TextRun({
                  text: line,
                  size: 22,
                  font: 'Calibri',
                  color: '1E293B',
                }),
              ]
            : [
                new TextRun({
                  text: line,
                  break: 1,
                  size: 22,
                  font: 'Calibri',
                  color: '1E293B',
                }),
              ]
        ),
      })
    );
  }

  const doc = new Document({
    sections: [
      {
        properties: {
          page: {
            margin: { top: 1080, right: 1080, bottom: 1080, left: 1080 },
          },
        },
        children,
      },
    ],
  });

  return Buffer.from(await Packer.toBuffer(doc));
}

export async function buildCoverLetterPdfBuffer(params: {
  body: string;
  candidateName?: string;
  candidateContact?: string;
  subjectLine?: string;
}): Promise<Buffer> {
  const safeName = params.candidateName?.trim() || 'Candidate';
  const safeContact = params.candidateContact?.trim() || '';
  const paragraphs = params.body
    .replace(/\r\n/g, '\n')
    .split(/\n{2,}/)
    .map((p) => p.trim())
    .filter(Boolean);

  return new Promise<Buffer>((resolve, reject) => {
    const doc = new PDFDocument({
      size: 'LETTER',
      margins: { top: 64, bottom: 64, left: 68, right: 68 },
      info: {
        Title: `${safeName} - Cover Letter`,
        Author: safeName,
      },
    });

    const chunks: Buffer[] = [];
    doc.on('data', (chunk: Buffer) => chunks.push(chunk));
    doc.on('end', () => resolve(Buffer.concat(chunks)));
    doc.on('error', reject);

    const contentWidth = doc.page.width - doc.page.margins.left - doc.page.margins.right;

    doc.font('Helvetica-Bold').fontSize(16).fillColor('#0f172a').text(safeName, { width: contentWidth });
    if (safeContact) {
      doc.moveDown(0.15);
      doc.font('Helvetica').fontSize(9.5).fillColor('#475569').text(safeContact, { width: contentWidth });
    }
    const lineY = doc.y + 8;
    doc
      .strokeColor('#cbd5e1')
      .lineWidth(0.75)
      .moveTo(doc.page.margins.left, lineY)
      .lineTo(doc.page.margins.left + contentWidth, lineY)
      .stroke();
    doc.moveDown(1.1);

    doc
      .font('Helvetica')
      .fontSize(10)
      .fillColor('#475569')
      .text(
        new Date().toLocaleDateString('en-US', {
          year: 'numeric',
          month: 'long',
          day: 'numeric',
        }),
        { width: contentWidth }
      );
    doc.moveDown(0.8);

    if (params.subjectLine?.trim()) {
      doc
        .font('Helvetica-Bold')
        .fontSize(10.5)
        .fillColor('#1e3a8a')
        .text(`Re: ${params.subjectLine.trim()}`, { width: contentWidth });
      doc.moveDown(0.8);
    }

    for (const para of paragraphs) {
      if (doc.y > doc.page.height - doc.page.margins.bottom - 50) {
        doc.addPage();
      }
      doc
        .font('Helvetica')
        .fontSize(10.5)
        .fillColor('#1e293b')
        .text(para, { width: contentWidth, lineGap: 3 });
      doc.moveDown(0.8);
    }

    doc.end();
  });
}

export function sanitizeExportFilename(raw: string, ext: 'docx' | 'pdf' | 'txt'): string {
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${slug || 'resume'}.${ext}`;
}
