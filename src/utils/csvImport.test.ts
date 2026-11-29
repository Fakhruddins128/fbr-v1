import { parseImportFile, summariseImport, toFileRow, ColumnSpec } from './csvImport';

interface ItemRow extends Record<string, unknown> {
  hsCode: string;
  description: string;
  unitPrice: string;
  uom: string;
}

const COLUMNS: ColumnSpec<ItemRow>[] = [
  { header: 'HSCode', field: 'hsCode', required: true },
  { header: 'Description', field: 'description', required: true },
  { header: 'UnitPrice', field: 'unitPrice', required: true },
  { header: 'UoM', field: 'uom' }
];

const HEADER = 'HSCode,Description,UnitPrice,UoM';

describe('toFileRow', () => {
  it('counts the header, so numbers match a spreadsheet', () => {
    expect(toFileRow(0)).toBe(2);
    expect(toFileRow(4)).toBe(6);
  });
});

describe('parseImportFile', () => {
  it('maps a sound file', () => {
    const { rows, errors } = parseImportFile<ItemRow>(
      `${HEADER}\n1234.5678,Widget,100,KG`,
      COLUMNS
    );

    expect(errors).toEqual([]);
    expect(rows).toEqual([
      { hsCode: '1234.5678', description: 'Widget', unitPrice: '100', uom: 'KG' }
    ]);
  });

  it('keeps a quoted field containing commas intact', () => {
    // The app's default UoM has two commas in it. Splitting on commas put
    // "pieces" into UnitPrice and lost the rest.
    const { rows, errors } = parseImportFile<ItemRow>(
      `${HEADER}\n1234.5678,Widget,100,"Numbers, pieces, units"`,
      COLUMNS
    );

    expect(errors).toEqual([]);
    expect(rows[0].uom).toBe('Numbers, pieces, units');
  });

  it('matches headers regardless of case and padding', () => {
    const { rows, errors } = parseImportFile<ItemRow>(
      '  hscode , DESCRIPTION ,unitprice,UOM\n1,Widget,100,KG',
      COLUMNS
    );

    expect(errors).toEqual([]);
    expect(rows[0].hsCode).toBe('1');
  });

  it('trims values', () => {
    const { rows } = parseImportFile<ItemRow>(`${HEADER}\n  1  ,  Widget  ,100,KG`, COLUMNS);

    expect(rows[0].hsCode).toBe('1');
    expect(rows[0].description).toBe('Widget');
  });

  it('reports an empty file', () => {
    expect(parseImportFile<ItemRow>('', COLUMNS).errors[0].message).toBe('The file is empty');
  });

  it('reports a header with no data rows', () => {
    const { rows, errors } = parseImportFile<ItemRow>(HEADER, COLUMNS);

    expect(rows).toEqual([]);
    expect(errors[0].message).toBe('The file has a header row but no data rows');
  });

  it('ignores blank lines rather than reporting them as bad rows', () => {
    const { rows, errors } = parseImportFile<ItemRow>(
      `${HEADER}\n1,Widget,100,KG\n\n\n2,Other,200,KG\n`,
      COLUMNS
    );

    expect(errors).toEqual([]);
    expect(rows).toHaveLength(2);
  });

  it('names the missing columns and what it did find', () => {
    const { rows, errors } = parseImportFile<ItemRow>('HSCode,UoM\n1,KG', COLUMNS);

    expect(rows).toEqual([]);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('Missing required columns: Description, UnitPrice');
    expect(errors[0].message).toContain('Found: HSCode, UoM');
  });

  it('does not require an optional column to be present', () => {
    const { rows, errors } = parseImportFile<ItemRow>(
      'HSCode,Description,UnitPrice\n1,Widget,100',
      COLUMNS
    );

    expect(errors).toEqual([]);
    expect(rows[0].uom).toBe('');
  });

  it('reports a blank required value against its row and column', () => {
    const { errors } = parseImportFile<ItemRow>(`${HEADER}\n1,,100,KG`, COLUMNS);

    expect(errors).toEqual([
      { row: 2, field: 'Description', message: 'Description is required' }
    ]);
  });

  it('reports every blank in a row, not just the first', () => {
    const { errors } = parseImportFile<ItemRow>(`${HEADER}\n,,100,KG`, COLUMNS);

    expect(errors.map((e) => e.field)).toEqual(['HSCode', 'Description']);
  });

  it('points at the right row when a later one is bad', () => {
    const { errors } = parseImportFile<ItemRow>(
      `${HEADER}\n1,A,100,KG\n2,B,200,KG\n3,,300,KG`,
      COLUMNS
    );

    expect(errors[0].row).toBe(4);
  });

  it('refuses a row whose cell count does not match the header', () => {
    const { errors } = parseImportFile<ItemRow>(`${HEADER}\n1,Widget,100`, COLUMNS);

    expect(errors).toHaveLength(1);
    expect(errors[0].row).toBe(2);
    expect(errors[0].message).toContain('3 values but the header has 4');
    expect(errors[0].message).toContain('unquoted comma');
  });

  it('does not map a row it refused, so no column is silently shifted', () => {
    const { rows } = parseImportFile<ItemRow>(
      `${HEADER}\n1,Widget,100\n2,Other,200,KG`,
      COLUMNS
    );

    expect(rows).toHaveLength(1);
    expect(rows[0].hsCode).toBe('2');
  });
});

describe('summariseImport', () => {
  it('reports a clean import', () => {
    expect(summariseImport(3, [], 'items', 'item')).toEqual({
      message: 'Imported 3 items',
      severity: 'success'
    });
  });

  it('uses the singular for one row', () => {
    expect(summariseImport(1, [], 'items', 'item').message).toBe('Imported 1 item');
  });

  it('says nothing was imported, and counts problems and rows separately', () => {
    const errors = [
      { row: 2, field: 'A', message: 'x' },
      { row: 2, field: 'B', message: 'y' },
      { row: 5, field: 'A', message: 'z' }
    ];

    expect(summariseImport(0, errors, 'items', 'item')).toEqual({
      message: 'Nothing was imported. 3 problems found across 2 rows.',
      severity: 'error'
    });
  });

  it('uses the singular for a single problem in a single row', () => {
    const errors = [{ row: 2, field: 'A', message: 'x' }];

    expect(summariseImport(0, errors, 'items', 'item').message).toBe(
      'Nothing was imported. 1 problem found across 1 row.'
    );
  });
});
