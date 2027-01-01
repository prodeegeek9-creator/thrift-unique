import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router-dom';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import PageHeader from '../../components/ui/PageHeader.jsx';
import { Field, INPUT } from '../../components/ListingEditor.jsx';
import { useTenant } from '../../lib/TenantContext.jsx';
import { fetchImports, fetchTemplates, startImport } from '../../lib/products.js';
import { formatNaira } from '../../lib/money.js';
import { keys } from '../../lib/queryKeys.js';
import { COLUMNS, MAX_ROWS, guessColumns, parseCsv, readRow } from '../../../shared/importRows.js';

// Many listings from one file: pick it, check which column is which, see what
// will happen, and let it run. Reading a row is shared/importRows.js, which
// the Worker uses too, so the preview is what is imported.

const PREVIEW = 5;

export default function ImportListings() {
  const { tenant } = useTenant();
  const tenantId = tenant?.id;
  const qc = useQueryClient();
  const [file, setFile] = useState(null); // { name, headings, rows }
  const [columns, setColumns] = useState([]);
  const [templateId, setTemplateId] = useState('');
  const [error, setError] = useState(null);

  const { data: templates } = useQuery({ queryKey: keys.templates(tenantId), queryFn: fetchTemplates, enabled: Boolean(tenantId) });
  const kinds = (templates ?? []).filter((t) => t.active);
  const template = kinds.find((t) => t.id === templateId) ?? kinds[0] ?? null;
  const fields = (template?.fields ?? []).filter((f) => !['image', 'video'].includes(f.type));

  const { data: imports } = useQuery({
    queryKey: ['tenant', tenantId, 'imports'],
    queryFn: () => fetchImports(tenantId),
    enabled: Boolean(tenantId),
    refetchInterval: (q) => (q.state.data?.[0]?.status === 'running' ? 4_000 : false),
  });
  const running = imports?.[0]?.status === 'running';

  // The column guesses know the kind's own fields, so they are made again when
  // the kind changes.
  useEffect(() => {
    if (file) setColumns(guessColumns(file.headings, fields));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file, template?.id]);

  const rows = useMemo(() => {
    if (!file) return [];
    return file.rows.map(({ line, cells }) => {
      const named = {};
      columns.forEach((c, i) => c && (named[c] = cells[i] ?? ''));
      return { line, cells: named, read: readRow(named, template) };
    });
  }, [file, columns, template]);
  const usable = rows.filter((r) => r.read);
  const ready = usable.filter((r) => !r.read.problems.length).length;

  async function pick(chosen) {
    if (!chosen) return;
    setError(null);
    if (!/\.(csv|txt|tsv)$/i.test(chosen.name)) {
      return setError('Choose a CSV file. In Excel or Google Sheets, use “Save as” or “Download” and pick CSV.');
    }
    const [headings, ...rest] = parseCsv(await chosen.text());
    const found = rest.map((cells, i) => ({ line: i + 2, cells })).filter((r) => r.cells.some((c) => c.trim()));
    if (!headings || !found.length) return setError('That file has no items in it. The first row should be the column names.');
    if (found.length > MAX_ROWS) return setError(`That file has ${found.length} items. Import up to ${MAX_ROWS} at a time.`);
    return setFile({ name: chosen.name, headings, rows: found });
  }

  const start = useMutation({
    mutationFn: () =>
      startImport(tenantId, { file: file.name, template_id: template?.id ?? null, rows: usable.map(({ line, cells }) => ({ line, cells })) }),
    onSuccess: () => {
      setFile(null);
      qc.invalidateQueries({ queryKey: ['tenant', tenantId, 'imports'] });
    },
    onError: (e) => setError(e.message),
  });

  // New listings show as the import makes them.
  useEffect(() => {
    if (tenantId && !running) qc.invalidateQueries({ queryKey: ['tenant', tenantId, 'listings'] });
  }, [running, qc, tenantId]);

  const sample = `data:text/csv;charset=utf-8,${encodeURIComponent(
    `Item name,Price,${template?.uses_condition ? 'Condition,' : ''}Quantity,${fields.map((f) => `"${f.label}",`).join('')}Description,Photo links\n`
  )}`;

  return (
    <>
      <PageHeader
        title="Import a file"
        subtitle="Add many items at once from Excel or Google Sheets."
        actions={
          <Link to="/dashboard/listings" className="rounded-pill border border-line bg-surface px-4 py-2 text-sm font-semibold text-ink">
            Back to listings
          </Link>
        }
      />

      {!file ? (
        <section className="card max-w-2xl p-4">
          {kinds.length > 1 ? (
            <Field label="What kind of items are they?">
              <select value={template?.id ?? ''} onChange={(e) => setTemplateId(e.target.value)} className={INPUT}>
                {kinds.map((t) => (
                  <option key={t.id} value={t.id}>{t.name}</option>
                ))}
              </select>
            </Field>
          ) : null}
          <ol className="mt-4 list-decimal space-y-2 pl-5 text-sm text-ink">
            <li>
              Put one item on each row, with column names on the first row.{' '}
              <a href={sample} download="vendwyze-items.csv" className="font-semibold text-green">Get a file to fill in</a>
            </li>
            <li>For photos, put web links that start with https:// and open the picture itself. Up to 4, with a space between them.</li>
            <li>Save it as CSV, then choose it here. Up to {MAX_ROWS} items at a time.</li>
          </ol>
          <label className={`mt-4 block rounded-pill bg-green py-2.5 text-center text-sm font-semibold text-white ${running ? 'opacity-50' : 'cursor-pointer'}`}>
            {running ? 'Wait for the current file to finish' : 'Choose a CSV file'}
            <input
              type="file"
              accept=".csv,.tsv,.txt,text/csv"
              disabled={running}
              className="sr-only"
              onChange={(e) => {
                pick(e.target.files?.[0]);
                e.target.value = '';
              }}
            />
          </label>
          {error ? <p role="alert" className="mt-3 text-sm text-red">{error}</p> : null}
        </section>
      ) : (
        <section className="card max-w-2xl p-4">
          <h2 className="break-words text-sm font-semibold text-ink">{file.name}</h2>
          <p className="mt-1 text-xs text-muted">Check that each column is what it says. Leave out the ones you don't need.</p>
          <ul className="mt-3 divide-y divide-line">
            {file.headings.map((h, i) => (
              <li key={i} className="grid grid-cols-2 items-center gap-3 py-2">
                <div className="min-w-0">
                  <p className="truncate text-sm text-ink">{h || `Column ${i + 1}`}</p>
                  <p className="truncate text-[11px] text-muted">{file.rows.find((r) => r.cells[i]?.trim())?.cells[i] ?? 'Empty'}</p>
                </div>
                <select
                  aria-label={`What “${h || `Column ${i + 1}`}” is`}
                  value={columns[i] ?? ''}
                  onChange={(e) => {
                    const id = e.target.value || null;
                    // One column for each thing: the last pick wins.
                    setColumns((cs) => file.headings.map((_, n) => (n === i ? id : id && cs[n] === id ? null : cs[n] ?? null)));
                  }}
                  className={INPUT}
                >
                  <option value="">Leave out</option>
                  {COLUMNS.filter((c) => c.id !== 'condition' || !template || template.uses_condition).map((c) => (
                    <option key={c.id} value={c.id}>{c.label}</option>
                  ))}
                  {fields.map((f) => (
                    <option key={f.key} value={`field:${f.key}`}>{f.label}</option>
                  ))}
                </select>
              </li>
            ))}
          </ul>

          {!columns.includes('title') ? (
            <p className="mt-3 text-sm text-red">Pick the column with the item names.</p>
          ) : (
            <>
              <p className="mt-4 text-sm text-ink">
                <strong>{ready}</strong> ready to go on sale
                {usable.length > ready ? <>, <strong>{usable.length - ready}</strong> to finish as {usable.length - ready === 1 ? 'a draft' : 'drafts'}</> : null}
                {rows.length > usable.length ? <>, <strong>{rows.length - usable.length}</strong> left out with no name</> : null}.
              </p>
              <ul className="mt-2 divide-y divide-line rounded-lg border border-line text-xs">
                {usable.slice(0, PREVIEW).map(({ line, read }) => (
                  <li key={line} className="px-3 py-2">
                    <p className="text-ink">
                      {read.fields.title} · {read.fields.price ? formatNaira(read.fields.price) : 'no price'}
                    </p>
                    {read.problems.length ? <p className="mt-0.5 text-amber">{read.problems.join(' ')}</p> : null}
                  </li>
                ))}
                {usable.length > PREVIEW ? <li className="px-3 py-2 text-muted">and {usable.length - PREVIEW} more</li> : null}
              </ul>
            </>
          )}
          {error ? <p role="alert" className="mt-3 text-sm text-red">{error}</p> : null}
          <div className="mt-4 flex gap-2">
            <button
              type="button"
              disabled={start.isPending || !usable.length}
              onClick={() => {
                setError(null);
                start.mutate();
              }}
              className="flex-1 rounded-pill bg-green py-2.5 text-sm font-semibold text-white disabled:opacity-50"
            >
              {start.isPending ? 'Starting…' : `Import ${usable.length} item${usable.length === 1 ? '' : 's'}`}
            </button>
            <button type="button" onClick={() => setFile(null)} className="rounded-pill border border-line px-5 py-2.5 text-sm font-medium text-ink">
              Cancel
            </button>
          </div>
        </section>
      )}

      {(imports ?? []).map((b) => (
        <Progress key={b.id} batch={b} />
      ))}
    </>
  );
}

function Progress({ batch }) {
  const n = (status) => batch.rows.filter((r) => r.status === status).length;
  const said = batch.rows.filter((r) => r.note);
  const waiting = n('queued');
  return (
    <section className="card mt-4 max-w-2xl p-4">
      <h2 className="break-words text-sm font-semibold text-ink">{batch.file_name || 'Imported file'}</h2>
      <p className="mt-1 text-xs text-muted">
        {batch.status === 'running'
          ? `Working: ${batch.rows.length - waiting} of ${batch.rows.length} done. You can leave this page.`
          : `${n('live')} on sale · ${n('draft')} draft${n('draft') === 1 ? '' : 's'} · ${n('failed')} skipped`}
      </p>
      {n('draft') ? (
        <Link to="/dashboard/listings?status=draft" className="mt-2 inline-block text-xs font-semibold text-green">
          Finish the drafts
        </Link>
      ) : null}
      {said.length ? (
        <details className="mt-2 text-xs">
          <summary className="cursor-pointer text-ink">What needs a look ({said.length})</summary>
          <ul className="mt-2 max-h-64 divide-y divide-line overflow-y-auto">
            {said.map((r) => (
              <li key={r.line} className="py-1.5">
                <span className="text-ink">Row {r.line}, {r.title}:</span> <span className="text-muted">{r.note}</span>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </section>
  );
}
