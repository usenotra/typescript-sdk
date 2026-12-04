import {
  MCP_CAPTURE_MAX_LENGTH,
  MCP_CAPTURE_STRING_MAX_LENGTH,
  MCP_REDACTED_VALUE,
  MCP_SENSITIVE_KEY_PATTERN,
} from "./constants.js";

function redact(value: unknown): unknown {
  if (typeof value === "string") {
    return value.length > MCP_CAPTURE_STRING_MAX_LENGTH
      ? `${value.slice(0, MCP_CAPTURE_STRING_MAX_LENGTH)}…`
      : value;
  }
  if (Array.isArray(value)) {
    return value.map(redact);
  }
  if (typeof value === "object" && value !== null) {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        MCP_SENSITIVE_KEY_PATTERN.test(key) ? MCP_REDACTED_VALUE : redact(entry),
      ])
    );
  }
  return value;
}

export function captureJson(value: unknown): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  return JSON.stringify(redact(value)).slice(0, MCP_CAPTURE_MAX_LENGTH);
}

export function byteLength(value: unknown): number {
  return value === undefined
    ? 0
    : new TextEncoder().encode(JSON.stringify(value)).length;
}

const EMAIL_PATTERN = /(?<![\w.%+-])[\w.%+-]+@[a-z\d-]+(?:\.[a-z\d-]+)*\.[a-z]{2,}/gi;
const IPV6_PATTERN = /(?<![\w:])(?:[\da-f]{0,4}:){2,7}[\da-f]{0,4}(?![\w:])/gi;
const IPV4_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;
const SSN_PATTERN = /\b\d{3}-\d{2}-\d{4}\b/g;
const CARD_PATTERN = /(?<!\+)\b\d(?:[ -]?\d){12,18}\b/g;
const PHONE_PATTERN = /(?:\+|\b)\d[\d\s().-]{7,}\d\b/g;
const ISO_DATE_SPLIT_PATTERN = /(\b\d{4}-\d{2}-\d{2}\b)/;

function passesLuhn(digits: string): boolean {
  let sum = 0;
  for (let index = 0; index < digits.length; index++) {
    let digit = Number(digits[digits.length - 1 - index]);
    if (index % 2 === 1) {
      digit *= 2;
      if (digit > 9) {
        digit -= 9;
      }
    }
    sum += digit;
  }
  return sum % 10 === 0;
}

/**
 * Replaces email addresses, IP addresses, card numbers, US social security
 * numbers and phone numbers in free text with `[redacted]`. Used for what an
 * agent writes into `_intent`, which can mention the people it works for.
 */
export function redactPersonalData(text: string): string {
  return text
    .replace(EMAIL_PATTERN, MCP_REDACTED_VALUE)
    .replace(IPV6_PATTERN, (match) =>
      // Clock times such as 12:30:45 have two colons and no `::`.
      match.includes("::") || match.split(":").length > 3 ? MCP_REDACTED_VALUE : match
    )
    .replace(IPV4_PATTERN, MCP_REDACTED_VALUE)
    .replace(SSN_PATTERN, MCP_REDACTED_VALUE)
    .replace(CARD_PATTERN, (match) => outsideDates(match, redactCard))
    .replace(PHONE_PATTERN, (match) => outsideDates(match, redactPhone));
}

/**
 * Dates such as 2026-12-04 are neither card nor phone numbers, alone, in a
 * range or next to one, so only the parts between them are checked.
 */
function outsideDates(match: string, redactPart: (text: string) => string): string {
  return match
    .split(ISO_DATE_SPLIT_PATTERN)
    .map((part, index) => (index % 2 === 1 ? part : redactPart(part)))
    .join("");
}

function redactCard(text: string): string {
  const number = text.trim();
  const digits = number.replace(/\D/g, "");
  return digits.length >= 13 && passesLuhn(digits)
    ? text.replace(number, MCP_REDACTED_VALUE)
    : text;
}

/**
 * Needs a `+` or a separator, so plain ids and counts are kept. No upper
 * bound: two numbers next to each other match as one.
 */
function redactPhone(text: string): string {
  const number = text.trim();
  const digits = number.replace(/\D/g, "").length;
  const formatted = number.startsWith("+") || /[\s().-]/.test(number);
  return formatted && digits >= 9 ? text.replace(number, MCP_REDACTED_VALUE) : text;
}
