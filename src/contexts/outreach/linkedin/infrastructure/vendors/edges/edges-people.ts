import type { GatewayProfile, NetworkDistance, SearchItem } from "../../../application/linkedin-ports";
import { linkedinSlug } from "../../../domain/linkedin";
import { EdgesRequestError } from "./edges-http";
import { oneLine, safeDecode, textOrNull } from "@/shared/text";
import { asRecord } from "@/shared/record-of";

const ACOAA = /^ACoAA[\w-]+$/;
const PROFILE_URL = /^https:\/\/(?:(?:www|[a-z]{2})\.)?linkedin\.com\/(?:in|pub|sales\/people|sales\/lead)\/[^\s/]+/i;
const BARE_ID = /^AC[\w-]{20,}$/;

export type Json = Record<string, unknown>;
export { asRecord as obj, textOrNull as str };
export const rows = (value: unknown): Json[] => (Array.isArray(value) ? value.map(asRecord) : []);
export const firstOf = (body: unknown): Json => (Array.isArray(body) ? asRecord(body[0]) : asRecord(body));

/** A list answer's rows, for a read that decides something. Any other shape throws, an empty answer too: read as empty, it would pass for "nothing new". */
export function listOf(body: unknown): Json[] {
  if (Array.isArray(body)) return rows(body);
  throw new EdgesRequestError(0, "unreadable", "Edges answered a list with something else.");
}

/** The ACoAA member id every engine keys on. An ACwAA Sales Navigator id is not one. */
export const acoaaOf = (value: unknown): string | null => {
  const id = textOrNull(value);
  return id && ACOAA.test(id) ? id : null;
};

/** A numeric LinkedIn member id as a string. */
export function memberIdOf(value: unknown): string | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return String(Math.trunc(value));
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return value.trim();
  return null;
}

/** A stored slug may be decoded (Hangul, accents) or still percent-encoded, and goes out encoded once. */
const inUrl = (id: string) => `https://www.linkedin.com/in/${encodeURIComponent(safeDecode(id))}`;

/** The `linkedin_profile_url` for a lookup: a URL Edges takes as is, an AC id, or a slug under `/in/` by the rule people use. */
export function lookupUrl(identifier: string): string | null {
  const value = identifier.trim();
  if (PROFILE_URL.test(value)) return value.replace(/^https:\/\/(?:[a-z]{2}\.)?linkedin\.com/i, "https://www.linkedin.com");
  if (BARE_ID.test(value)) return inUrl(value);
  const slug = linkedinSlug(value);
  return slug ? inUrl(slug) : null;
}

/** The public slug first: `/in/<ACoAA>` was only checked for lookups, and answers those with fewer fields. */
export const recipientUrl = (to: { member: string | null; slug: string | null }): string | null => (to.slug ? inUrl(to.slug) : to.member ? inUrl(to.member) : null);

/** A profile URL that is public, not a hashed id. */
export function publicProfileUrl(url: unknown): string | null {
  const value = textOrNull(url);
  const slug = value?.match(/linkedin\.com\/in\/([^/?#]+)/)?.[1];
  return value && slug && !/^AC[\w-]{20,}$/.test(slug) ? value : null;
}

export const fullName = (row: Json) => textOrNull(row.full_name) ?? ([textOrNull(row.first_name), textOrNull(row.last_name)].filter(Boolean).join(" ") || null);

function distanceOf(raw: unknown): NetworkDistance {
  const text = String(raw ?? "").toLowerCase();
  if (/^(1|1st|first|distance_1)/.test(text)) return "first";
  if (/^(2|2nd|second|distance_2)/.test(text)) return "second";
  if (/^(3|3rd|third|distance_3)/.test(text)) return "third";
  return "unknown";
}

/** `linkedin-extract-people` as a profile; null when it names no ACoAA id, which every send needs. */
export function profileFrom(body: unknown): GatewayProfile | null {
  const p = firstOf(body);
  const member = acoaaOf(p.sales_navigator_profile_id);
  if (!member) return null;
  const urlSlug = textOrNull(p.linkedin_profile_url)?.match(/linkedin\.com\/in\/([^/?#]+)/)?.[1] ?? null;
  return {
    member,
    publicSlug: textOrNull(p.linkedin_profile_handle)?.toLowerCase() ?? (urlSlug && !/^ac[\w-]{20,}$/i.test(urlSlug) ? urlSlug.toLowerCase() : null),
    firstName: textOrNull(p.first_name),
    lastName: textOrNull(p.last_name),
    headline: textOrNull(p.headline),
    location: textOrNull(p.location),
    pictureUrl: textOrNull(p.profile_image_url),
    networkDistance: distanceOf(p.connection_degree),
    isPremium: false,
  };
}

/** `linkedin-me` as the account's own profile; null when it names no ACoAA id. */
export function ownProfileFrom(body: unknown): GatewayProfile | null {
  const me = firstOf(body);
  const member = acoaaOf(me.sales_navigator_profile_id);
  if (!member) return null;
  const title = textOrNull(me.job_title);
  return {
    member,
    publicSlug: textOrNull(me.handle)?.toLowerCase() ?? null,
    firstName: textOrNull(me.first_name) ?? textOrNull(me.full_name),
    lastName: textOrNull(me.last_name),
    // LinkedIn answers "--" for an empty headline.
    headline: title && title !== "--" ? title : null,
    location: null,
    pictureUrl: textOrNull(me.profile_image_url),
    networkDistance: "unknown",
    isPremium: me.premium_subscriber === true,
  };
}

export function searchItemFrom(raw: unknown): SearchItem | null {
  const item = asRecord(raw);
  const handle = textOrNull(item.linkedin_profile_handle);
  const profileUrl = textOrNull(item.linkedin_profile_url) ?? (handle ? inUrl(handle) : null);
  const identifier = handle ?? profileUrl ?? textOrNull(item.sales_navigator_profile_id);
  if (!identifier) return null;
  return {
    identifier,
    profileUrl,
    name: fullName(item),
    headline: textOrNull(item.headline) ?? textOrNull(item.job_title),
    location: textOrNull(item.location),
    networkDistance: textOrNull(item.connection_degree),
    raw: item,
  };
}

/** Edges' dates sometimes arrive JSON-quoted. Milliseconds, or NaN. */
export function edgesTime(raw: unknown): number {
  const text = textOrNull(raw)?.replace(/^"+|"+$/g, "");
  return text ? Date.parse(text) : Number.NaN;
}

export const normalizedText = (value: unknown) => oneLine(String(value ?? ""));
