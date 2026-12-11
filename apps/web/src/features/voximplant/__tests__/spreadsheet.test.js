import { describe, expect, it } from 'vitest';
import { detectPhoneColumn, parseCsv, renderPreview, slugify, tableFromMatrix, variablesInText } from '../spreadsheet';

describe('planilhas de contatos', () => {
  it('lê CSV com ponto e vírgula, BOM, aspas e quebra de linha dentro de aspas', () => {
    const rows = parseCsv('﻿nome;telefone;obs\r\n"Silva; Maria";85999990000;"linha 1\nlinha 2"\r\n\r\n');
    expect(rows).toEqual([['nome', 'telefone', 'obs'], ['Silva; Maria', '85999990000', 'linha 1\nlinha 2']]);
    expect(parseCsv('a,b\n1,"x ""y"""')).toEqual([['a', 'b'], ['1', 'x "y"']]);
  });

  it('nomeia cabeçalhos repetidos/vazios e detecta o telefone pelo nome ou pelo conteúdo', () => {
    const table = tableFromMatrix([['Nome', '', 'Nome', 'Contato'], ['Ana', 'x', 'B', '(85) 99999-0000'], ['Bia', 'y', 'C', '85988887777']]);
    expect(table.headers).toEqual(['Nome', 'Coluna 2', 'Nome (2)', 'Contato']);
    expect(detectPhoneColumn(table.headers, table.rows)).toBe('Contato');
    expect(detectPhoneColumn(['Celular 1', 'Nome'], [])).toBe('Celular 1');
    expect(slugify('Convênio / Órgão')).toBe('convenio_orgao');
  });

  it('acha as variáveis do roteiro e monta a prévia', () => {
    expect(variablesInText('{{first_name}} tem {{saque}} em {{CURRENT_DATE 0}} {{ saque }}')).toEqual(['first_name', 'saque']);
    expect(renderPreview('Oi {{first_name}}, {{cidade}} {{CURRENT_DATE 0}}')).toBe('Oi Maria, [cidade] {{CURRENT_DATE 0}}');
  });
});
