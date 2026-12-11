import { inflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';

import { buildXlsx } from './xlsx';

/** Lê as entradas de um ZIP pelo diretório central (o suficiente para conferir o que geramos). */
function entries(zip: Buffer) {
  const end = zip.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = zip.readUInt16LE(end + 10);
  let at = zip.readUInt32LE(end + 16);
  const files: Record<string, string> = {};
  for (let i = 0; i < count; i += 1) {
    const size = zip.readUInt32LE(at + 20);
    const nameLength = zip.readUInt16LE(at + 28);
    const local = zip.readUInt32LE(at + 42);
    const name = zip.subarray(at + 46, at + 46 + nameLength).toString();
    const dataStart = local + 30 + zip.readUInt16LE(local + 26) + zip.readUInt16LE(local + 28);
    files[name] = inflateRawSync(zip.subarray(dataStart, dataStart + size)).toString();
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  return files;
}

describe('planilha XLSX para a Vox', () => {
  it('gera uma aba só com texto, escapando XML e tirando caracteres de controle', () => {
    const zip = buildXlsx([['phone', 'nome'], ['5585991016749', 'Ana & <Bia> "Jr"\u0007'], ['5521977776666', 'Ação']]);
    expect(zip.subarray(0, 2).toString()).toBe('PK');
    const files = entries(zip);
    expect(Object.keys(files)).toEqual(['[Content_Types].xml', '_rels/.rels', 'xl/workbook.xml', 'xl/_rels/workbook.xml.rels', 'xl/worksheets/sheet1.xml']);
    const sheet = files['xl/worksheets/sheet1.xml']!;
    // Telefone como texto (t="inlineStr"), para não virar 5.58599E+12.
    expect(sheet).toContain('<c r="A2" t="inlineStr"><is><t xml:space="preserve">5585991016749</t></is></c>');
    expect(sheet).toContain('<t xml:space="preserve">Ana &amp; &lt;Bia&gt; &quot;Jr&quot;</t>');
    expect(sheet).toContain('<t xml:space="preserve">Ação</t>');
    expect(buildXlsx([['a']])).toEqual(buildXlsx([['a']]));
  });
});
