"use client";

import Link from "next/link";
import { useEffect, useRef, useState, type ChangeEvent, type Ref } from "react";
import { Button, buttonVariants } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Field, FieldLabel } from "@/components/ui/field";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ScrollableTable } from "@/components/ui/scrollable-table";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CUSTOM_LABEL_MAX, describeCustomLabels } from "@/contexts/people/domain/custom-fields";
import { confirmLabel, RESULT_EXAMPLES, summaryChangesAnything, type ImportSummary, type SkipGroup } from "@/contexts/people/domain/import-summary";
import type { ImportReport } from "@/contexts/people/application/import-leads";
import { cn } from "@/components/ui/utils";
import { runApiAction, type ActionFailure } from "@/app/_lib/api-action";
import { callApi } from "@/app/_lib/api-client";
import { useApiAction } from "@/app/_lib/use-api-action";
import { countOf, formatCount } from "@/shared/format-number";
import { TARGETS, TARGET_GROUPS, customLabelOf, describeCustom, mappingError, selectValue, type Mapping } from "./mapping";
import { useMediaQuery } from "@/components/hooks/use-media-query";
import { must } from "@/shared/must";

interface Preview {
  headers: string[];
  totalRows: number;
  /** Up to three distinct non-empty values per column. */
  examples: Record<string, string[]>;
  suggestedMapping: Mapping;
}

const NETWORK_ERROR = "MiaSDR could not be reached. Check your connection and try again.";

/** The refusal's sentence, or the network line when no answer came. */
const failure = (result: ActionFailure) => (result.status === 0 ? NETWORK_ERROR : result.error);

const SKIP_LABELS: Record<SkipGroup["kind"], string> = {
  invalid_email: "Skipped, the email is not valid",
  missing_identifier: "Skipped, no email or LinkedIn profile",
  file_conflict: "Skipped, email and LinkedIn match different rows of the file",
  conflict: "Skipped, email and LinkedIn match different leads",
};

export function ImportWizard() {
  const fileRef = useRef<HTMLInputElement>(null);
  const summaryRef = useRef<HTMLElement>(null);
  // Server render and first paint assume wide.
  const wide = useMediaQuery("(min-width: 640px)", true);
  const [step, setStep] = useState<1 | 2>(1);
  const [file, setFile] = useState<File | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [mapping, setMapping] = useState<Mapping>({});
  const [country, setCountry] = useState("");
  // Reading, checking and importing use the same file and mapping, so they share one key; the tag names the step.
  const { run, isBusy, busyTag } = useApiAction<"file">();
  const anyBusy = isBusy("file");
  const [error, setError] = useState<string | null>(null);
  const [summary, setSummary] = useState<ImportSummary | null>(null);
  const [report, setReport] = useState<ImportReport | null>(null);

  // The summary is the point of the review step, so keyboard and screen reader users land on it.
  useEffect(() => {
    if (summary) summaryRef.current?.focus();
  }, [summary]);

  async function onFile(event: ChangeEvent<HTMLInputElement>) {
    const chosen = event.target.files?.[0] ?? null;
    setFile(chosen);
    setPreview(null);
    setSummary(null);
    setReport(null);
    setError(null);
    setStep(1);
    if (!chosen) return;
    const body = new FormData();
    body.set("file", chosen);
    await run("file", async () => {
      const result = await runApiAction(callApi<Preview>("/api/leads/import/preview", "POST", body), { expectData: true });
      if (!result.ok) return setError(failure(result));
      setPreview(result.data);
      setMapping(result.data.suggestedMapping);
      setStep(2);
    }, "reading");
  }

  /** A change to the mapping or the country makes the last summary wrong, so it goes. */
  function edit(change: (current: Mapping) => Mapping) {
    setSummary(null);
    setMapping(change);
  }

  function setTarget(header: string, value: string | null) {
    edit((current) => ({ ...current, [header]: value === "custom" ? `custom:${header.trim().slice(0, CUSTOM_LABEL_MAX)}` : (value ?? "skip") }));
  }

  function setLabel(header: string, label: string) {
    edit((current) => ({ ...current, [header]: `custom:${label}` }));
  }

  function importBody() {
    const body = new FormData();
    body.set("file", must(file, "a chosen file"));
    body.set("mapping", JSON.stringify(mapping));
    body.set("defaultCountry", country);
    return body;
  }

  async function review() {
    if (!file || !preview) return;
    await run("file", async () => {
      setError(null);
      const result = await runApiAction(callApi<ImportSummary>("/api/leads/import/summary", "POST", importBody()), { expectData: true });
      if (!result.ok) return setError(failure(result));
      setSummary(result.data);
    }, "checking");
  }

  async function runImport() {
    if (!file || !preview) return;
    await run("file", async () => {
      setError(null);
      // The report replaces the wizard and links to the leads, so nothing reloads here.
      const result = await runApiAction(callApi<ImportReport>("/api/leads/import", "POST", importBody()), { expectData: true });
      if (!result.ok) return setError(failure(result));
      setReport(result.data);
    }, "importing");
  }

  function reset() {
    setFile(null);
    setPreview(null);
    setMapping({});
    setCountry("");
    setSummary(null);
    setReport(null);
    setError(null);
    setStep(1);
    if (fileRef.current) fileRef.current.value = "";
  }

  if (report) return <Result report={report} onReset={reset} />;

  const blocking = preview ? mappingError(preview.headers, mapping) : null;
  const customInfo = preview ? describeCustom(preview.headers, mapping) : new Map<string, ReturnType<typeof describeCustomLabels>[number]>();
  // On a phone the step buttons share the row, each 44px tall.
  const buttonClass = "max-sm:flex-1";

  return (
    <div className="stack-section max-w-4xl">
      {step === 1 && (
        <section className="stack-group">
          <div className="stack-field">
            <h2 className="heading-section">1. Choose a file</h2>
            <p className="text-sm text-muted-foreground">
              Use a CSV or Excel (.xlsx) file with column names in the first row. Each lead needs an email or a LinkedIn profile. The limit is 5 MB and 10,000 rows. CSV files can separate values with commas, semicolons or tabs. MiaSDR reads the first sheet of an Excel file and refuses files with macros.
            </p>
          </div>
          <div className="stack-group">
            <div>
              <a href="/api/leads/import/sample" download className={buttonVariants({ variant: "outline", touch: true })}>
                Download sample CSV
              </a>
            </div>
            <Input
              ref={fileRef}
              type="file"
              aria-label="Choose a CSV or XLSX file"
              accept=".csv,.xlsx,text/csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
              onChange={onFile}
              disabled={anyBusy}
              touch
              className="max-sm:file:h-8"
            />
            {busyTag("file") === "reading" && (
              <p role="status" className="text-sm text-muted-foreground">
                Reading the file…
              </p>
            )}
            {preview && file && (
              <p className="text-sm">
                <span className="font-medium break-all">{file.name}</span>
                <span className="text-muted-foreground">: {countOf(preview.totalRows, "row")}, {countOf(preview.headers.length, "column")}.</span>
              </p>
            )}
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
          </div>
          <div className="flex flex-wrap gap-2">
            <Link href="/leads" className={cn(buttonVariants({ variant: "ghost", touch: true }), buttonClass)}>
              Cancel
            </Link>
            <Button touch className={buttonClass} onClick={() => setStep(2)} disabled={!preview || anyBusy}>
              Continue
            </Button>
          </div>
        </section>
      )}

      {step === 2 && preview && (
        <section className="stack-group">
          <div className="stack-field">
            <h2 className="heading-section">2. Match columns</h2>
            <p className="text-sm text-muted-foreground">
              {countOf(preview.totalRows, "row")} found. Each lead needs an email or a LinkedIn profile. A full name column fills first and last name when the file has none. Columns MiaSDR does not recognize become custom fields you can use in campaigns. Choose &quot;Keep in source data only&quot; to store a column without a field.
            </p>
          </div>
          <div className="stack-group">
            {wide ? (
              <ScrollableTable>
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Column in your file</TableHead>
                    <TableHead>Examples</TableHead>
                    <TableHead>Import as</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {preview.headers.map((header) => (
                    <TableRow key={header}>
                      <TableCell className="max-w-56 align-top font-medium break-words whitespace-normal">{header}</TableCell>
                      <TableCell className="max-w-64 align-top">
                        <Examples values={preview.examples[header] ?? []} />
                      </TableCell>
                      <TableCell className="align-top">
                        <TargetSelect header={header} mapping={mapping} onTarget={setTarget} className="w-60" />
                        {customInfo.has(header) && (
                          <CustomField header={header} label={customLabelOf(mapping[header])} info={must(customInfo.get(header), "the custom field")} onLabel={(label) => setLabel(header, label)} className="w-60" />
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
              </ScrollableTable>
            ) : (
              <ul className="grid divide-y" aria-label="Columns in your file">
                {preview.headers.map((header) => (
                  <li key={header} className="grid gap-2 py-3 first:pt-0 last:pb-0">
                    <p className="font-medium break-words">{header}</p>
                    <Examples values={preview.examples[header] ?? []} />
                    <TargetSelect header={header} mapping={mapping} onTarget={setTarget} className="w-full data-[size=default]:h-11" />
                    {customInfo.has(header) && (
                      <CustomField header={header} label={customLabelOf(mapping[header])} info={must(customInfo.get(header), "the custom field")} onLabel={(label) => setLabel(header, label)} className="w-full" />
                    )}
                  </li>
                ))}
              </ul>
            )}
            <Field className="max-w-xs">
              <FieldLabel htmlFor="country">Country for phone numbers without a country code (optional, overrides the organization default)</FieldLabel>
              <Input
                id="country"
                value={country}
                onChange={(e) => {
                  setSummary(null);
                  setCountry(e.target.value.toUpperCase());
                }}
                maxLength={2}
                placeholder="KR, US, …"
                touch
              />
            </Field>
            <p className="text-sm text-muted-foreground">MiaSDR matches leads already in your database by email or LinkedIn profile. A value in your file replaces the stored value. An empty cell never erases anything.</p>
            {error && (
              <p role="alert" className="text-sm text-destructive">
                {error}
              </p>
            )}
            {blocking && (
              <p role="alert" className="text-sm text-destructive">
                {blocking}
              </p>
            )}
            {summary && <SummaryPanel summary={summary} panelRef={summaryRef} />}
          </div>
          <div className="flex flex-wrap gap-2">
            <Button variant="outline" touch className={buttonClass} onClick={() => setStep(1)} disabled={anyBusy}>
              Back
            </Button>
            <Link href="/leads" className={cn(buttonVariants({ variant: "ghost", touch: true }), buttonClass)}>
              Cancel
            </Link>
            {summary ? (
              <Button touch className={cn(buttonClass, "sm:ml-auto")} onClick={() => void runImport()} disabled={anyBusy || Boolean(blocking) || !summaryChangesAnything(summary)}>
                {busyTag("file") === "importing" ? "Importing…" : confirmLabel(summary)}
              </Button>
            ) : (
              <Button touch className={cn(buttonClass, "sm:ml-auto")} onClick={() => void review()} disabled={anyBusy || Boolean(blocking) || preview.totalRows === 0}>
                {busyTag("file") === "checking" ? "Checking…" : "Review import"}
              </Button>
            )}
          </div>
        </section>
      )}

    </div>
  );
}

function Examples({ values }: { values: string[] }) {
  if (values.length === 0) return <p className="text-sm text-muted-foreground">No values</p>;
  return (
    <ul className="grid gap-0.5 text-sm text-muted-foreground">
      {values.map((value) => (
        <li key={value} className="break-words">
          {value}
        </li>
      ))}
    </ul>
  );
}

function TargetSelect({ header, mapping, onTarget, className }: { header: string; mapping: Mapping; onTarget: (header: string, value: string | null) => void; className: string }) {
  return (
    <Select items={TARGETS} value={selectValue(mapping[header] ?? "skip")} onValueChange={(v) => onTarget(header, v)}>
      <SelectTrigger className={className} aria-label={`Import ${header} as`}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {TARGET_GROUPS.map((group) => (
          <SelectGroup key={group.label}>
            <SelectLabel>{group.label}</SelectLabel>
            {group.options.map((t) => (
              <SelectItem key={t.value} value={t.value}>
                {t.label}
              </SelectItem>
            ))}
          </SelectGroup>
        ))}
      </SelectContent>
    </Select>
  );
}

function SummaryPanel({ summary, panelRef }: { summary: ImportSummary; panelRef: Ref<HTMLElement> }) {
  const empty = !summaryChangesAnything(summary);
  const all: Array<{ label: string; count: number; examples?: ImportReport["issues"]["invalid"]; always?: boolean }> = [
    { label: "New leads", count: summary.created, always: true },
    { label: "Existing leads to update", count: summary.updated, always: true },
    { label: "Already up to date", count: summary.unchanged, always: true },
    ...summary.skipped.map((g) => ({ label: SKIP_LABELS[g.kind], count: g.count, examples: g.examples })),
    { label: "Repeated in the file, merged into the first row", count: summary.duplicates.count, examples: summary.duplicates.examples },
    { label: "Values ignored, the row is still imported", count: summary.ignored.count, examples: summary.ignored.examples },
  ];
  const rows = all.filter((r) => r.always || r.count > 0);
  return (
    <section ref={panelRef} tabIndex={-1} role="status" aria-labelledby="import-summary-title" className="stack-group border-t pt-group outline-none focus-visible:ring-3 focus-visible:ring-ring/50">
      <div className="stack-field">
        <h3 id="import-summary-title" className="heading-subsection">
          Review before importing
        </h3>
        <p className="text-sm text-muted-foreground">
          {countOf(summary.totalRows, "row")} read. Nothing is saved until you import. Row numbers count data rows, not the header.
        </p>
      </div>
      <ul className="grid gap-2 text-sm">
        {rows.map((row) => (
          <li key={row.label}>
            <div className="flex justify-between gap-6">
              <span className="text-muted-foreground">{row.label}</span>
              <span className="font-medium tabular-nums">{formatCount(row.count)}</span>
            </div>
            {row.examples && row.examples.length > 0 && (
              <ul className="mt-1 grid gap-0.5 text-xs text-muted-foreground">
                {row.examples.map((example) => (
                  <li key={example.row} className="break-words">
                    Row {formatCount(example.row)}: {example.reason}
                  </li>
                ))}
                {row.count > row.examples.length && <li>{formatCount(row.count - row.examples.length)} more. The result screen lists up to {RESULT_EXAMPLES} rows per kind.</li>}
              </ul>
            )}
          </li>
        ))}
      </ul>
      {summary.overwrites.length > 0 ? (
        <div className="grid gap-1 text-sm">
          <p className="font-medium">Replaces values already stored</p>
          <ul className="grid gap-0.5">
            {summary.overwrites.map((column) => (
              <li key={column.header} className="break-words">
                {column.header}: {countOf(column.leads, "lead")}
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">Empty cells never erase anything.</p>
        </div>
      ) : (
        <p className="text-sm text-muted-foreground">No stored value is replaced. Empty cells never erase anything.</p>
      )}
      {empty && <p className="text-sm">Nothing would change. Every row is skipped or already up to date. Go back to change the mapping, or choose another file.</p>}
    </section>
  );
}

function CustomField({ header, label, info, onLabel, className }: { header: string; label: string; info: { key: string | null; mergeField: string | null; problem: string | null }; onLabel: (label: string) => void; className: string }) {
  return (
    <div className="mt-2 grid gap-1">
      <Input aria-label={`Field name for ${header}`} value={label} onChange={(e) => onLabel(e.target.value)} touch className={className} />
      <p className="text-xs text-muted-foreground">
        {info.mergeField ? (
          <>
            Use <code>{`{{${info.mergeField}}}`}</code> in templates. {label.trim().length}/{CUSTOM_LABEL_MAX} characters.
          </>
        ) : (
          <>{label.trim().length}/{CUSTOM_LABEL_MAX} characters.</>
        )}
      </p>
      {info.problem && (
        <p role="alert" className="text-xs text-destructive">
          {info.problem}
        </p>
      )}
    </div>
  );
}

function Result({ report, onReset }: { report: ImportReport; onReset: () => void }) {
  const s = report.stats;
  const doneRef = useRef<HTMLDivElement>(null);
  useEffect(() => doneRef.current?.focus(), []);
  // Only new leads carry this import as their source, so the filtered list holds exactly `created` leads.
  const addable = s.created;
  const rows: Array<[string, number]> = [
    ["New leads", s.created],
    ["Updated", s.updated],
    ["Already up to date", s.unchanged],
    ["Skipped, no valid email or LinkedIn", s.invalid],
    ["Merged duplicate rows in the file", s.duplicatesInFile],
    ["Skipped, email and LinkedIn match different leads", s.conflicts],
    ["New companies", s.companiesCreated],
    ...(s.rawTruncatedRows > 0 ? ([["Rows whose source data was cut to the size limit", s.rawTruncatedRows]] as Array<[string, number]>) : []),
  ];
  const issues = [
    ...report.issues.invalid.map((i) => ({ ...i, kind: "Skipped" })),
    ...report.issues.conflicts.map((i) => ({ ...i, kind: "Conflict" })),
    ...report.issues.duplicates.map((i) => ({ ...i, kind: "Merged" })),
    ...report.issues.warnings.map((i) => ({ ...i, kind: "Note" })),
  ];
  return (
    <div className="max-w-3xl">
      <section className="stack-group pb-section">
        <div ref={doneRef} tabIndex={-1} role="status" className="stack-field outline-none">
          <h2 className="heading-section">Import finished</h2>
          <p className="text-sm text-muted-foreground">{countOf(s.totalRows, "row")} read.</p>
        </div>
        <div>
          <dl className="grid grid-cols-[1fr_auto] gap-x-6 gap-y-1 text-sm">
            {rows.map(([label, value]) => (
              <div key={label} className="contents">
                <dt className="text-muted-foreground">{label}</dt>
                <dd className="text-right font-medium tabular-nums">{formatCount(value)}</dd>
              </div>
            ))}
          </dl>
        </div>
        <div className="flex flex-wrap gap-2">
          {addable > 0 && report.runId && (
            <Link href={`/leads?source=${encodeURIComponent(`import:${report.runId}`)}`} className={cn(buttonVariants())}>
              Add these {formatCount(addable)} to a campaign
            </Link>
          )}
          <Link href="/leads" className={cn(buttonVariants({ variant: addable > 0 && report.runId ? "outline" : "default" }))}>
            View leads
          </Link>
          <Button variant="outline" onClick={onReset}>
            Import another file
          </Button>
        </div>
      </section>
      {issues.length > 0 && (
        <section className="stack-group border-t pt-section">
          <div className="stack-field">
            <h2 className="heading-section">Rows to check</h2>
            <p className="text-sm text-muted-foreground">Up to {RESULT_EXAMPLES} rows per kind. Row numbers count data rows, not the header.</p>
          </div>
          <div>
            <ul className="grid gap-1 text-sm">
              {issues.map((issue, i) => (
                <li key={i}>
                  <span className="text-muted-foreground">
                    {issue.kind}, row {issue.row}:
                  </span>{" "}
                  {issue.reason}
                </li>
              ))}
            </ul>
          </div>
        </section>
      )}
    </div>
  );
}
