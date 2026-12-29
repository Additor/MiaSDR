"use client";

import { CheckCircle2Icon, KeyRoundIcon } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/shell/confirm-dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Field, FieldDescription, FieldError, FieldLabel } from "@/components/ui/field";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { gridRequest } from "../_lib/data/client";
import { centsToDollarsText, dollarsToCents } from "../_lib/data/run-request";
import { catalogGroups, impactText, usageLine, type CatalogEntry, type ProviderImpact, type ProviderUsage, type ProviderView } from "../_lib/data/providers";
import { useLoad } from "@/app/_lib/use-load";

interface Props {
  catalog: CatalogEntry[];
  providers: ProviderView[];
  onChanged: () => Promise<void>;
}

/** The provider catalog with connect, replace key and disconnect. A saved key is never shown again. */
export function ProviderManager({ catalog, providers, onChanged }: Props) {
  const [usage, setUsage] = useState<{ days: number; usage: ProviderUsage[] } | null>(null);
  const readUsage = useCallback(async () => {
    const res = await gridRequest<{ days: number; usage: ProviderUsage[] }>("/api/grid/providers/usage", "GET");
    return res.ok ? () => setUsage(res.data) : null;
  }, []);
  // A provider connected or removed changes the list, so the usage loads again.
  useLoad(readUsage, { again: providers.map((p) => p.key).join() });
  return (
    <div className="stack-section">
      {catalogGroups(catalog).map((group) => (
        <section key={group.label} aria-labelledby={`pg-${group.label}`} className="stack-field">
          <h3 id={`pg-${group.label}`} className="heading-item">
            {group.label}
          </h3>
          {/* One ruled list per group, no box per vendor. */}
          <ul className="divide-y">
            {group.entries.map((entry) => {
              const provider = providers.find((p) => p.key === entry.key);
              const used = provider && usage?.usage.find((u) => u.provider === provider.key);
              return (
                <li key={entry.key}>
                  <ProviderRow entry={entry} provider={provider} usage={used && usage ? { ...used, days: usage.days } : undefined} onChanged={onChanged} />
                </li>
              );
            })}
          </ul>
        </section>
      ))}
    </div>
  );
}

/** One vendor: its connection state, and Connect or Settings with the key, the price and the rate limit. */
export function ProviderRow({ entry, provider, usage, onChanged }: { entry: CatalogEntry; provider: ProviderView | undefined; usage?: ProviderUsage & { days: number }; onChanged: () => Promise<void> }) {
  const [open, setOpen] = useState(false);
  const [creds, setCreds] = useState<Record<string, string>>({});
  const [baseUrl, setBaseUrl] = useState("");
  const [configText, setConfigText] = useState("");
  const [rate, setRate] = useState(provider?.rateLimitPerMin === null || provider?.rateLimitPerMin === undefined ? "" : String(provider.rateLimitPerMin));
  // The catalog's own price per action still applies when this is 0, as the server takes the higher of the two.
  const [price, setPrice] = useState(centsToDollarsText(provider?.defaultCostCents ?? 0));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const available = entry.status === "available";
  const isHttp = entry.adapter === "http";
  const credentialHint = [provider?.hasCredential ? "Leave blank to keep the saved key. A saved key is never shown again." : null, isHttp ? "MiaSDR cannot check a Custom HTTP key; a wrong one fails on the first call." : null].filter(Boolean).join(" ");

  async function save() {
    setBusy(true);
    setError(null);
    const credentials = Object.fromEntries(Object.entries(creds).filter(([, v]) => v.trim() !== ""));
    let config: Record<string, unknown> | undefined;
    if (isHttp && configText.trim()) {
      try {
        config = JSON.parse(configText) as Record<string, unknown>;
      } catch {
        setBusy(false);
        return setError("The configuration is not valid JSON.");
      }
    }
    const nextPrice = price.trim() === "" ? 0 : dollarsToCents(price);
    if (nextPrice === null) {
      setBusy(false);
      return setError("Enter the price as zero or more dollars.");
    }
    // Limits and price change only when edited; blank calls per minute means no limit.
    const limits: Record<string, unknown> = {};
    if (provider) {
      const nextRate = rate.trim() === "" ? null : Math.max(1, Math.floor(Number(rate) || 0));
      if (nextRate !== provider.rateLimitPerMin) limits.rateLimitPerMin = nextRate;
      if (nextPrice !== provider.defaultCostCents) limits.defaultCostCents = nextPrice;
    }
    const res = provider
      ? await gridRequest(`/api/grid/providers/${provider.id}`, "PATCH", { credentials: Object.keys(credentials).length > 0 ? credentials : undefined, ...limits, ...(isHttp ? { baseUrl: baseUrl || undefined, config } : {}) })
      : await gridRequest("/api/grid/providers", "POST", { adapter: entry.key, credentials, defaultCostCents: nextPrice, ...(isHttp ? { baseUrl, config } : {}) });
    setBusy(false);
    if (!res.ok) return setError(res.error);
    // The key leaves the form state as soon as it is saved.
    setCreds({});
    setOpen(false);
    toast.success(`${entry.name} ${provider ? "updated" : "connected"}.`);
    await onChanged();
  }

  // A null impact means the check failed; the confirmation says so instead of claiming nothing uses the provider.
  const [confirm, setConfirm] = useState<{ kind: "off" | "disconnect"; impact: ProviderImpact | null } | null>(null);

  // Turning on needs no warning. Turning off and disconnecting first show which columns and waiting cells they touch.
  async function ask(kind: "off" | "disconnect") {
    if (!provider) return;
    const res = await gridRequest<ProviderImpact>(`/api/grid/providers/${provider.id}/impact`, "GET");
    setConfirm({ kind, impact: res.ok && res.data ? res.data : null });
  }

  async function turnOn() {
    if (!provider) return;
    const res = await gridRequest(`/api/grid/providers/${provider.id}`, "PATCH", { enabled: true });
    if (!res.ok) toast.error(res.error ?? "Could not update the provider.");
    await onChanged();
  }

  /** Turns off or disconnects after the confirmation. A failure throws, so ConfirmDialog keeps the dialog open and shows the message. */
  async function confirmed() {
    if (!provider || !confirm) return;
    const off = confirm.kind === "off";
    const res = off ? await gridRequest(`/api/grid/providers/${provider.id}`, "PATCH", { enabled: false }) : await gridRequest(`/api/grid/providers/${provider.id}`, "DELETE");
    if (!res.ok) throw new Error(res.error ?? (off ? "Could not update the provider." : "Could not disconnect the provider."));
    if (!off) toast.success(`${entry.name} disconnected.`);
    void onChanged();
  }

  return (
    <div className="py-3">
      <div className="flex flex-wrap items-center gap-2">
        <div className="min-w-0 flex-1">
          <p className="flex items-center gap-2 text-sm font-medium">
            {entry.name}
            {!available && <Badge variant="outline">Catalog only</Badge>}
            {provider && provider.hasCredential && (
              <Badge variant="secondary">
                <CheckCircle2Icon /> {isHttp ? "Key saved, not checked" : "Key checked and saved"}
              </Badge>
            )}
            {provider && !provider.enabled && <Badge variant="secondary">Off</Badge>}
          </p>
          <p className="max-w-[72ch] text-xs text-muted-foreground">{entry.description}</p>
          {usage && <p className="mt-1 text-xs text-muted-foreground tabular-nums">{usageLine(usage)}</p>}
        </div>
        {available && (
          <div className="flex shrink-0 gap-1.5">
            {provider && (
              <Button type="button" size="sm" variant="ghost" onClick={() => (provider.enabled ? void ask("off") : void turnOn())}>
                {provider.enabled ? "Turn off" : "Turn on"}
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
              <KeyRoundIcon /> {provider ? "Settings" : "Connect"}
            </Button>
            {provider && (
              <Button type="button" size="sm" variant="ghost" onClick={() => void ask("disconnect")}>
                Disconnect
              </Button>
            )}
          </div>
        )}
      </div>
      {open && (
        <form
          className="mt-3 grid gap-group transition-[opacity,translate] duration-(--duration-menu) ease-out starting:opacity-0 motion-safe:starting:-translate-y-1"
          onSubmit={(e) => {
            e.preventDefault();
            void save();
          }}
          autoComplete="off"
        >
          {entry.credentialFields.map((f) => (
            <Field key={f.key}>
              <FieldLabel htmlFor={`cred-${entry.key}-${f.key}`}>{f.label}</FieldLabel>
              <Input
                id={`cred-${entry.key}-${f.key}`}
                aria-describedby={credentialHint ? `cred-${entry.key}-${f.key}-hint` : undefined}
                type="password"
                autoComplete="new-password"
                spellCheck={false}
                value={creds[f.key] ?? ""}
                onChange={(e) => setCreds((c) => ({ ...c, [f.key]: e.target.value }))}
                placeholder={provider?.hasCredential ? "Saved" : ""}
              />
              {credentialHint && <FieldDescription id={`cred-${entry.key}-${f.key}-hint`}>{credentialHint}</FieldDescription>}
            </Field>
          ))}
          <div className="grid gap-group sm:grid-cols-2">
            <Field>
              <FieldLabel htmlFor={`price-${entry.key}`}>Price per lookup ($)</FieldLabel>
              <Input id={`price-${entry.key}`} type="number" min={0} step={0.001} value={price} onChange={(e) => setPrice(e.target.value)} className="w-28" aria-describedby={`price-${entry.key}-hint`} />
              <FieldDescription id={`price-${entry.key}-hint`}>What one lookup costs you on your plan. Estimates and dollar caps use it. Leave 0 to use the vendor&apos;s listed price or count its credits.</FieldDescription>
            </Field>
            {provider && (
              <Field>
                <FieldLabel htmlFor={`rate-${entry.key}`}>Calls per minute</FieldLabel>
                <Input id={`rate-${entry.key}`} type="number" min={1} value={rate} onChange={(e) => setRate(e.target.value)} className="w-28" aria-describedby={`rate-${entry.key}-hint`} />
                <FieldDescription id={`rate-${entry.key}-hint`}>Your plan&apos;s limit. Leave blank for no limit.</FieldDescription>
              </Field>
            )}
          </div>
          {isHttp && (
            <>
              <Field>
                <FieldLabel htmlFor="http-base">Base URL</FieldLabel>
                <Input id="http-base" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://api.example.com" aria-describedby="http-base-hint" />
                <FieldDescription id="http-base-hint">https only. The host must be on the operator&apos;s allow-list.</FieldDescription>
              </Field>
              <Field>
                <FieldLabel htmlFor="http-config">Configuration (JSON)</FieldLabel>
                <Textarea id="http-config" rows={6} className="font-mono text-xs" value={configText} onChange={(e) => setConfigText(e.target.value)} spellCheck={false} aria-describedby="http-config-hint" />
                <FieldDescription id="http-config-hint">Auth mode and the actions this API offers.</FieldDescription>
              </Field>
            </>
          )}
          <FieldError>{error}</FieldError>
          <div>
            <Button type="submit" size="sm" disabled={busy}>
              {busy ? "Saving…" : provider ? "Save" : "Connect"}
            </Button>
          </div>
        </form>
      )}
      {confirm && provider && (
        <ConfirmDialog
          open
          onOpenChange={(o) => !o && setConfirm(null)}
          title={confirm.kind === "off" ? `Turn off ${entry.name}?` : `Disconnect ${entry.name}?`}
          description={impactText(confirm.kind, confirm.impact)}
          confirmLabel={confirm.kind === "off" ? "Turn off" : "Disconnect"}
          pendingLabel={confirm.kind === "off" ? "Turning off…" : "Disconnecting…"}
          destructive={confirm.kind === "disconnect"}
          onConfirm={confirmed}
        >
          {confirm.impact && confirm.impact.columns.length > 0 && (
            <ul className="grid gap-1 text-sm">
              {confirm.impact.columns.map((c) => (
                <li key={`${c.tableId}:${c.columnName}`}>
                  {c.tableName} › {c.columnName}
                  {c.waterfall && <span className="text-muted-foreground"> (tried in order)</span>}
                </li>
              ))}
            </ul>
          )}
        </ConfirmDialog>
      )}
    </div>
  );
}
